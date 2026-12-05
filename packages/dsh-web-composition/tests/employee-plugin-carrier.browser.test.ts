import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrowserArtifacts } from './browser-artifacts';
import { registerVocationalCatalogTests } from './employee-vocational-catalog.browser-suite';
import {
  brandBody,
  brandBodyName,
  brandMediaFixtureEmployee,
  brandMediaFixtureScope,
  longTitle,
  startBrandMediaBrowserApi,
  topicTitle,
} from './fixtures/employee-brand-media-http';
import { startInstalledProfile } from './installed-profile';
import { documentSession, processSession } from './native-history.mjs';
import './account-selection-directory.browser-cases';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite(
  'vocational catalog on the installed rc.2 AppFrame',
  registerVocationalCatalogTests,
);

function privatePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  return Buffer.from(
    pdf +
      'xref\n0 4\n0000000000 65535 f \n' +
      offsets.join('') +
      `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`,
  );
}

suite('employee plugin carrier on the installed rc.2 Host', () => {
  let host: Awaited<ReturnType<typeof startInstalledProfile>>;
  let browser: Browser;
  let artifacts: string;

  beforeAll(async () => {
    const evidence = process.env.ALLRICE_RUN_PLUGIN_ARTIFACTS;
    artifacts = await createBrowserArtifacts(
      evidence && join(process.env.HOME!, '..', 'evidence', evidence),
    );
    console.info('Plugin carrier Chromium evidence:', artifacts);
    const directory = await mkdtemp(join(tmpdir(), 'allrice-plugin-carrier-'));
    try {
      const bundle = await build({
        entryPoints: [
          fileURLToPath(
            new URL(
              './fixtures/employee-plugin-carrier-client.tsx',
              import.meta.url,
            ),
          ),
        ],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'browser',
        jsx: 'automatic',
        external: [
          'react',
          'react/jsx-runtime',
          '@deepseek-ai/dsh-client-ui-primitives',
        ],
      });
      const client = join(directory, 'client.js');
      await writeFile(
        client,
        `window.__ModuleLoader__.load({id:'@allrice/composition-test-fixture',factory:(require)=>{
const module={exports:{}},exports=module.exports;
${bundle.outputFiles[0]!.text}
return module.exports.createCarrierProbe(require);
}});`,
      );
      host = await startInstalledProfile(pathToFileURL(client), {
        hostFixture: {
          source: new URL(
            './fixtures/employee-plugin-carrier-host.js',
            import.meta.url,
          ),
          patch: [
            {
              id: 'agent-default-model',
              config: { provider: 'carrier-browser', model: 'carrier-fixture' },
            },
          ],
        },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
    });
    await writeFile(
      join(artifacts, 'browser.json'),
      JSON.stringify(
        {
          browser: browser.version(),
          platform: process.platform,
          dsh: '0.2.1-rc.2',
          commit: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          dpr: 1,
        },
        null,
        2,
      ),
    );
  }, 90_000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      await host?.close();
    }
  });

  async function openWorkbench(
    width = 1440,
    theme: 'light' | 'dark' = 'light',
    session = processSession,
    brand?: Awaited<ReturnType<typeof startBrandMediaBrowserApi>>,
  ) {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 1000 },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.warn('Installed profile:', error));
    page.on('console', (message) => {
      if (brand && message.type() === 'error')
        console.warn('Installed profile console:', message.text());
    });
    page.setDefaultTimeout(8_000);
    const prompts: string[] = [];
    const muxes: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname.endsWith('/api/session/prompt')
      )
        prompts.push(request.postData() ?? '');
    });
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname.endsWith('/api/remote.mux'))
        muxes.push(socket.url());
    });
    await page.goto(host.authUrl);
    const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
    await proceed.waitFor({ timeout: 5_000 }).catch(() => {});
    if (await proceed.isVisible()) await proceed.click();
    const outer = host.origin + '/__plugin_carrier_outer';
    if (brand) {
      await page.addInitScript(
        ({ scope, nativeId, employee }) => {
          if (window === top) return;
          const lifetime = new AbortController();
          const resource = new AbortController();
          window.__brandMediaBrowser = { resource };
          Object.assign(window, {
            __ALLRICE_D_ENTRY_LIFETIME__: lifetime.signal,
            __ALLRICE_EMPLOYEE_PLUGIN_SELECTION__: (id: string) =>
              id === nativeId && !resource.signal.aborted
                ? { scope, signal: resource.signal }
                : null,
          });
          const activateProduct = () => {
            if (!document.body) return;
            const app =
              document.getElementById('app') ?? document.createElement('div');
            app.id = 'app';
            Object.assign(app.dataset, {
              scopeId: crypto.randomUUID(),
              organizationId: scope.organizationId,
              viewerId: scope.personId,
              workspaceId: scope.workspaceId,
              employeeInstanceId: scope.employeeInstanceId,
              threadId: scope.threadId,
              nativeSessionId: nativeId,
            });
            if (!app.isConnected) document.body.prepend(app);
            const directory = document.createElement('script');
            directory.type = 'application/json';
            directory.id = 'allrice-employee-directory';
            directory.textContent = JSON.stringify({
              organizationId: scope.organizationId,
              workspaceId: scope.workspaceId,
              viewerId: scope.personId,
              employees: [
                {
                  id: scope.employeeInstanceId,
                  isDefault: false,
                  ownerId: scope.personId,
                  organizationId: scope.organizationId,
                  workspaceId: scope.workspaceId,
                  revision: employee.revision,
                  currentVersion: {
                    id: employee.versionId,
                    manifest: { name: '品牌编辑' },
                  },
                },
              ],
              sessions: [
                {
                  id: scope.threadId,
                  employeeInstanceId: scope.employeeInstanceId,
                  employeeAssignmentId: scope.employeeInstanceId,
                  employeeVersionId: employee.versionId,
                  ownerId: scope.personId,
                  organizationId: scope.organizationId,
                  workspaceId: scope.workspaceId,
                  title: '品牌素材准备',
                  archivedAt: null,
                  updatedAt: '2026-11-27T00:00:00.000Z',
                },
              ],
            });
            document.body.append(directory);
            observer.disconnect();
          };
          const observer = new MutationObserver(activateProduct);
          observer.observe(document, { childList: true, subtree: true });
          activateProduct();
        },
        {
          scope: brandMediaFixtureScope,
          nativeId: session,
          employee: brandMediaFixtureEmployee,
        },
      );
      await page.route(
        /\/api\/v1\/(d-entry\/panels\/|workbench\/files)/,
        (route) => {
          const url = new URL(route.request().url());
          return route.continue({
            url: brand.origin + url.pathname + url.search,
          });
        },
      );
    }
    await page.route(outer, (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><iframe title="workbench" src="/" style="border:0;width:100%;height:100dvh;display:block"></iframe></body>',
      }),
    );
    await page.goto(outer);
    const workbench = page.frameLocator('iframe[title="workbench"]');
    const frame = await workbench
      .owner()
      .elementHandle()
      .then(async (node) => (await node.contentFrame())!);
    await frame.waitForFunction(
      (id) => window.__carrierProbe?.inspect(id).phase === 'ready',
      session,
    );
    await frame.evaluate(
      ({ session, theme }) => {
        window.__carrierProbe!.theme(theme);
        window.__carrierProbe!.selectThread(session);
      },
      { session, theme },
    );
    const chat = workbench.locator('[data-conversation-region="chat"]');
    const editor = workbench.locator(
      '[data-composer-input][contenteditable="true"]',
    );
    await editor.waitFor().catch(async (error) => {
      if (brand) {
        console.warn(
          await frame.evaluate(
            (id) => window.__carrierProbe?.inspect(id),
            session,
          ),
        );
        console.warn(await workbench.locator('body').ariaSnapshot());
      }
      throw error;
    });
    const panel = brand
      ? workbench.locator('[data-employee-brand-media]')
      : workbench.getByRole('region', {
          name: /员工插件主区载体验收样例/,
        });
    const launcher = workbench.getByRole('button', {
      name: '打开 品牌自媒体',
    });
    const openCapability = async () => {
      if (await launcher.isVisible()) return;
      if (width < 768) {
        const expand = workbench.getByRole('button', {
          name: '打开右侧边栏',
          exact: true,
        });
        if (await expand.isVisible()) await expand.click();
        const entry = workbench.getByRole('button').filter({
          has: workbench.locator('strong').filter({ hasText: /^能力$/ }),
        });
        if (!(await entry.isVisible())) {
          const guide = workbench.getByRole('tab', { name: /^开始/ });
          if (await guide.isVisible()) await guide.click();
          else
            await workbench
              .getByRole('button', { name: '新标签页', exact: true })
              .click();
        }
        await entry.click();
      } else {
        await workbench
          .getByLabel('工作台入口')
          .getByRole('button', { name: '能力', exact: true })
          .click();
      }
      await workbench.getByRole('tab', { name: /^能力/ }).waitFor();
      await launcher.waitFor();
    };
    const openPanel = async () => {
      if (brand) {
        await openCapability();
        await launcher.click();
      } else await frame.evaluate(() => window.__carrierProbe!.open());
      await panel.waitFor();
    };
    const inspect = () =>
      frame.evaluate((id) => window.__carrierProbe!.inspect(id), session);
    return {
      context,
      page,
      frame,
      workbench,
      chat,
      editor,
      panel,
      launcher,
      openCapability,
      openPanel,
      inspect,
      prompts,
      muxes,
    };
  }

  it('preserves selected thread and the complete unsent draft with its native @ reference', async () => {
    const {
      context,
      page,
      frame,
      workbench,
      chat,
      editor,
      panel,
      openPanel,
      inspect,
      prompts,
      muxes,
    } = await openWorkbench();
    try {
      const before = await inspect();
      expect(before.mounted).toBe(processSession);
      expect(before.retain.referenceCount).toBeGreaterThan(0);
      const readInput = () =>
        frame.evaluate(
          (id) => window.__carrierProbe!.inspectInput(id),
          processSession,
        );
      const documentCreated = await frame.evaluate(
        () => performance.timeOrigin,
      );
      const muxCount = muxes.length;
      expect(muxCount).toBeGreaterThan(0);
      await editor.fill('请核对保留草稿');
      await editor.press('End');
      await page.keyboard.insertText(' @carrier');
      const reference = 'carrier-reference.md';
      await workbench
        .getByRole('option', { name: reference, exact: false })
        .click();
      const draft = await editor.innerHTML();
      expect(draft).toContain('请核对保留草稿');
      expect(draft).toContain(reference);
      expect(
        await editor.locator('[contenteditable="false"]').count(),
      ).toBeGreaterThan(0);
      const semanticDraft = await readInput();
      expect(semanticDraft.occurrences).toHaveLength(1);
      await openPanel();
      await chat.waitFor({ state: 'detached' });
      const during = await inspect();
      expect(during.retain.retainedBy.mainView).toBe(1);
      await panel
        .getByRole('button', { name: '返回聊天', exact: true })
        .click();
      await editor.waitFor();
      const after = await inspect();
      const returnedSemanticDraft = await readInput();
      const sameFrameDocument =
        (await frame.evaluate(() => performance.timeOrigin)) ===
        documentCreated;
      await writeFile(
        join(artifacts, 'draft-state.json'),
        JSON.stringify(
          {
            before,
            during,
            after,
            draft,
            returned: await editor.innerHTML(),
            semanticDraft,
            returnedSemanticDraft,
            sameFrame: page.frames().includes(frame),
            sameFrameDocument,
            muxCountBefore: muxCount,
            muxCountAfter: muxes.length,
            promptCount: prompts.length,
          },
          null,
          2,
        ),
      );
      expect(during.retain.referenceCount).toBeGreaterThan(0);
      expect(after.mounted).toBe(processSession);
      expect([...after.ids].sort()).toEqual([...before.ids].sort());
      expect(page.frames().includes(frame)).toBe(true);
      expect(sameFrameDocument).toBe(true);
      expect(muxes).toHaveLength(muxCount);
      expect(await editor.innerHTML()).toBe(draft);
      expect(returnedSemanticDraft).toEqual(semanticDraft);
      expect(prompts).toEqual([]);
    } catch (error) {
      await page.screenshot({ path: join(artifacts, 'draft-failure.png') });
      await writeFile(
        join(artifacts, 'draft-failure.txt'),
        await workbench.locator('body').ariaSnapshot(),
      );
      throw error;
    } finally {
      await context.close();
    }
  }, 50_000);

  it('returns from BrandMedia to the same in-flight native turn and finishes the reply exactly once', async () => {
    const api = await startBrandMediaBrowserApi();
    const {
      context,
      page,
      workbench,
      editor,
      panel,
      openPanel,
      inspect,
      prompts,
    } = await openWorkbench(1440, 'light', documentSession, api).catch(
      async (error) => {
        await api.close();
        throw error;
      },
    );
    const fixture = join(host.root, 'fixture-plugin');
    try {
      const request = '请保持这次流式回复，不要重发。';
      const before = await inspect();
      const model = workbench.getByRole('button', { name: /^请?选择模型/ });
      await model.click();
      await workbench
        .getByRole('menuitemradio', { name: 'Carrier Fixture' })
        .click();
      await editor.fill(request);
      await editor.press('Enter');
      const reply = workbench.getByText(/切换前的流水标记。/);
      await reply.waitFor();
      await openPanel();
      await writeFile(join(fixture, 'send-while-open'), '');
      await expect
        .poll(async () =>
          access(join(fixture, 'sent-while-open')).then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      await panel
        .getByRole('button', { name: '返回聊天', exact: true })
        .click();
      await workbench
        .getByText('切换前的流水标记。插件打开时的流水标记。', { exact: true })
        .waitFor();
      await workbench
        .getByRole('button', { name: '停止生成', exact: true })
        .waitFor();
      await writeFile(join(fixture, 'finish-turn'), '');
      const complete =
        '切换前的流水标记。插件打开时的流水标记。返回聊天后的流水标记。';
      await workbench.getByText(complete, { exact: true }).waitFor();
      await expect
        .poll(async () => readFile(join(fixture, 'turns'), 'utf8'))
        .toBe('start\nfinish\n');
      expect(await workbench.getByText(complete, { exact: true }).count()).toBe(
        1,
      );
      expect(await workbench.getByText(request, { exact: true }).count()).toBe(
        1,
      );
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(request);
      const after = await inspect();
      expect(after.mounted).toBe(documentSession);
      expect([...after.ids].sort()).toEqual([...before.ids].sort());
      await writeFile(
        join(artifacts, 'stream-state.json'),
        JSON.stringify(
          {
            before,
            after,
            request,
            complete,
            providerCalls: await readFile(join(fixture, 'turns'), 'utf8'),
            promptCount: prompts.length,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      await page.screenshot({ path: join(artifacts, 'stream-failure.png') });
      await writeFile(
        join(artifacts, 'stream-failure.txt'),
        await workbench.locator('body').ariaSnapshot(),
      );
      throw error;
    } finally {
      await context.close();
      await api.close();
    }
  }, 55_000);

  it('opens BrandMedia from capabilities, saves private assets and returns the exact draft on revoke', async () => {
    const api = await startBrandMediaBrowserApi();
    const view = await openWorkbench(1440, 'light', processSession, api).catch(
      async (error) => {
        await api.close();
        throw error;
      },
    );
    const {
      context,
      page,
      frame,
      panel,
      editor,
      openPanel,
      workbench,
      inspect,
      prompts,
      muxes,
    } = view;
    try {
      const before = await inspect();
      const documentCreated = await frame.evaluate(
        () => performance.timeOrigin,
      );
      const muxCount = muxes.length;
      await editor.fill('这份资料留在原员工草稿');
      await editor.press('End');
      await page.keyboard.insertText(' @carrier');
      await workbench
        .getByRole('option', { name: 'carrier-reference.md', exact: false })
        .click();
      const draft = await editor.innerHTML();
      const input = await frame.evaluate(
        (id) => window.__carrierProbe!.inspectInput(id),
        processSession,
      );
      expect(input.occurrences).toHaveLength(1);
      await openPanel();
      await panel.getByRole('button', { name: '使用说明' }).click();
      await workbench
        .getByRole('dialog', { name: '使用说明' })
        .getByText('品牌 纸间小岛', { exact: true })
        .waitFor();
      await page.keyboard.press('Escape');
      await workbench.getByRole('dialog').waitFor({ state: 'hidden' });
      await panel.getByRole('tab', { name: '选题库' }).click();
      await panel.getByRole('button', { name: '创建稿件' }).click();
      await workbench
        .getByRole('dialog')
        .getByRole('button', { name: '创建稿件', exact: true })
        .click();
      await panel.getByRole('heading', { name: topicTitle }).waitFor();

      const privateFile = {
        name: '私有品牌参考.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('授权预览只能读取这份私有品牌参考。'),
      };
      await panel.getByRole('button', { name: '添加参考资料' }).click();
      const uploadDialog = workbench.getByRole('dialog');
      await uploadDialog.getByRole('tab', { name: '上传文件' }).click();
      await uploadDialog
        .locator('input[type="file"]')
        .setInputFiles(privateFile);
      api.interruptNextUpload();
      await uploadDialog
        .getByRole('button', { name: '添加', exact: true })
        .click();
      await panel.waitFor({ state: 'detached' });
      await editor.waitFor();
      await openPanel();
      await panel.getByRole('tab', { name: '文章库' }).click();
      await panel
        .getByRole('button', { name: topicTitle, exact: true })
        .click();
      await panel.getByRole('button', { name: '添加参考资料' }).click();
      await uploadDialog.getByRole('tab', { name: '上传文件' }).click();
      await uploadDialog
        .locator('input[type="file"]')
        .setInputFiles(privateFile);
      await uploadDialog
        .getByRole('button', { name: '添加', exact: true })
        .click();
      await panel.getByText(privateFile.name, { exact: true }).waitFor();
      expect(api.uploadRequests).toHaveLength(2);
      expect(api.uploadRequests[1]).toBe(api.uploadRequests[0]);
      await panel
        .getByRole('button', { name: '预览 ' + privateFile.name })
        .click();
      await workbench
        .getByRole('dialog', { name: '稿件预览' })
        .getByText(privateFile.buffer.toString('utf8'), { exact: false })
        .waitFor();
      await page.keyboard.press('Escape');
      await workbench.getByRole('dialog').waitFor({ state: 'hidden' });
      expect(await panel.isVisible()).toBe(true);
      const download = page.waitForEvent('download');
      await panel
        .getByRole('button', { name: '下载 ' + privateFile.name })
        .click();
      expect((await download).suggestedFilename()).toBe(privateFile.name);
      const legacyRequests: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/api/dsh-ui/'))
          legacyRequests.push(request.url());
      });
      const pdf = {
        name: '私有品牌参考.pdf',
        mimeType: 'application/pdf',
        buffer: privatePdf(),
      };
      await panel.getByRole('button', { name: '添加参考资料' }).click();
      await uploadDialog.getByRole('tab', { name: '上传文件' }).click();
      await uploadDialog.locator('input[type="file"]').setInputFiles(pdf);
      api.expireNextUpload();
      await uploadDialog
        .getByRole('button', { name: '添加', exact: true })
        .click();
      await uploadDialog.getByText('该上传已不可继续，请重新发起。').waitFor();
      await uploadDialog
        .getByRole('button', { name: '添加', exact: true })
        .click();
      await panel.getByRole('button', { name: '预览 ' + pdf.name }).click();
      expect(api.uploadRequests).toHaveLength(4);
      expect(api.uploadRequests[3]).not.toBe(api.uploadRequests[2]);
      const pdfFrame = workbench
        .getByRole('dialog', { name: '稿件预览' })
        .locator(`iframe[title="${pdf.name}"]`);
      expect(await pdfFrame.getAttribute('src')).toMatch(/^blob:/);
      expect(
        await pdfFrame.evaluate(async (node: HTMLIFrameElement) => {
          const response = await fetch(node.src);
          return {
            type: response.headers.get('content-type'),
            bytes: (await response.arrayBuffer()).byteLength,
          };
        }),
      ).toEqual({ type: pdf.mimeType, bytes: pdf.buffer.length });
      expect(legacyRequests).toEqual([]);
      await workbench
        .getByRole('dialog', { name: '稿件预览' })
        .getByRole('button', { name: '关闭', exact: true })
        .click();
      await pdfFrame.waitFor({ state: 'detached' });

      await panel.getByRole('button', { name: '排期', exact: true }).click();
      await workbench.getByLabel('发布时间').fill('2026-12-18T12:30');
      await workbench
        .getByRole('button', { name: '保存排期', exact: true })
        .click();
      await panel.getByText('排期已保存。', { exact: true }).waitFor();
      expect(api.calls).toMatchObject({ writes: 4, uploads: 2, downloads: 1 });
      expect(api.calls.previews).toBeGreaterThan(0);

      await panel.getByRole('button', { name: '排期', exact: true }).click();
      await workbench.getByRole('dialog', { name: '修改排期' }).waitFor();
      api.revoke();
      await panel.waitFor({ state: 'detached' });
      await workbench.getByRole('dialog').waitFor({ state: 'hidden' });
      await editor.waitFor();
      expect(await editor.innerHTML()).toBe(draft);
      expect(
        await frame.evaluate(
          (id) => window.__carrierProbe!.inspectInput(id),
          processSession,
        ),
      ).toEqual(input);
      const after = await inspect();
      expect(after.mounted).toBe(before.mounted);
      expect([...after.ids].sort()).toEqual([...before.ids].sort());
      expect(await frame.evaluate(() => performance.timeOrigin)).toBe(
        documentCreated,
      );
      expect(muxes).toHaveLength(muxCount);
      expect(prompts).toEqual([]);

      const launcher = workbench.getByRole('button', {
        name: '打开 品牌自媒体',
      });
      await launcher.waitFor({ state: 'hidden' });
      const refused = await frame.evaluate(
        async ({ scope, employee }) => {
          const query = new URLSearchParams({
            workspaceId: scope.workspaceId,
            threadId: scope.threadId,
          });
          const response = await fetch(
            `/api/v1/d-entry/panels/${scope.employeeInstanceId}/brand-media/workspace?${query}`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-allrice-expected-viewer-id': scope.personId,
                'x-allrice-module-binding-revision': '1',
                'x-allrice-employee-revision': String(employee.revision),
                'x-allrice-employee-version-id': employee.versionId,
              },
              body: '{}',
            },
          );
          return response.status;
        },
        { scope: brandMediaFixtureScope, employee: brandMediaFixtureEmployee },
      );
      expect(refused).toBe(403);
      expect(api.calls.writes).toBe(4);
      await writeFile(
        join(artifacts, 'brand-media-state.json'),
        JSON.stringify(
          { before, after, input, sameDraft: true, calls: api.calls },
          null,
          2,
        ),
      );
    } catch (error) {
      await page.screenshot({
        path: join(artifacts, 'brand-media-flow-failure.png'),
      });
      await writeFile(
        join(artifacts, 'brand-media-flow-failure.txt'),
        await workbench.locator('body').ariaSnapshot(),
      );
      throw error;
    } finally {
      await context.close();
      await api.close();
    }
  }, 55_000);

  it('withdraws the launch action from an already open Capability Dock', async () => {
    const api = await startBrandMediaBrowserApi();
    const view = await openWorkbench(1440, 'light', processSession, api).catch(
      async (error) => {
        await api.close();
        throw error;
      },
    );
    try {
      await view.openCapability();
      expect(await view.launcher.isVisible()).toBe(true);
      api.interrupt();
      await view.launcher.waitFor({ state: 'detached', timeout: 2_000 });
      await view.workbench
        .getByRole('button', { name: '重试', exact: true })
        .click();
      await view.launcher.waitFor();
      api.revoke();
      await view.launcher.waitFor({ state: 'detached', timeout: 2_000 });
      expect(await view.panel.isVisible()).toBe(false);
      expect(await view.editor.isVisible()).toBe(true);
    } finally {
      await view.context.close();
      await api.close();
    }
  }, 30_000);

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'renders BrandMedia on the real main slot at %ipx %s and restores keyboard focus',
    async (width, theme) => {
      const api = await startBrandMediaBrowserApi();
      const {
        context,
        page,
        frame,
        panel,
        editor,
        launcher,
        openCapability,
        workbench,
      } = await openWorkbench(width, theme, processSession, api).catch(
        async (error) => {
          await api.close();
          throw error;
        },
      );
      try {
        await openCapability();
        await launcher.focus();
        await page.keyboard.press('Enter');
        const back = panel.getByRole('button', {
          name: '返回聊天',
          exact: true,
        });
        const help = panel.getByRole('button', {
          name: '使用说明',
          exact: true,
        });
        const selectedTab = panel.getByRole('tab', { selected: true });
        const focused = (node: Element) => node === document.activeElement;
        await expect.poll(() => back.evaluate(focused)).toBe(true);
        await page.keyboard.press('Tab');
        expect(await selectedTab.evaluate(focused)).toBe(true);
        await page.keyboard.press('Tab');
        expect(await help.evaluate(focused)).toBe(true);
        await page.keyboard.press('Enter');
        const helpDialog = workbench.getByRole('dialog', { name: '使用说明' });
        await helpDialog
          .getByText('栏目 微信公众号 · 小红书', { exact: true })
          .waitFor();
        await expect
          .poll(() =>
            helpDialog.evaluate((dialog) =>
              dialog.contains(document.activeElement),
            ),
          )
          .toBe(true);
        await page.keyboard.press('Escape');
        await expect.poll(() => help.evaluate(focused)).toBe(true);
        await page.keyboard.press('Shift+Tab');
        expect(await selectedTab.evaluate(focused)).toBe(true);
        await page.keyboard.press('Shift+Tab');
        expect(await back.evaluate(focused)).toBe(true);
        await frame.waitForFunction(
          (mode) => document.documentElement.style.colorScheme === mode,
          theme,
        );
        const scheduledTitle = '从一页笔记开始，把年末的生活重新理一遍';
        await panel.getByRole('button', { name: scheduledTitle }).waitFor();
        if (width === 390) {
          await panel.getByRole('tab', { name: '文章库' }).click();
          await panel.getByRole('button', { name: longTitle }).click();
          const title = panel.getByRole('heading', { name: longTitle });
          await title.waitFor();
          expect(
            await title.evaluate((heading) => {
              const range = document.createRange();
              range.selectNodeContents(heading);
              return new Set(
                [...range.getClientRects()].map((rect) => rect.top),
              ).size;
            }),
          ).toBeGreaterThan(1);
          await panel.getByText(brandBodyName, { exact: true }).waitFor();
          await panel
            .getByText(brandBody.replace(/\s+/g, ' '), { exact: true })
            .waitFor();
        }
        expect(
          await frame.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        expect(
          await panel
            .locator('[role="tabpanel"]')
            .evaluate((node) => node.scrollWidth <= node.clientWidth),
        ).toBe(true);
        const measureContrast = (tags: Element[]) =>
          tags
            .filter((tag) => tag.checkVisibility())
            .map((tag) => {
              const canvas = document.createElement('canvas');
              canvas.width = canvas.height = 1;
              const paint = canvas.getContext('2d', {
                colorSpace: 'srgb',
                willReadFrequently: true,
              })!;
              const fill = (color: string) => {
                paint.fillStyle = color;
                paint.fillRect(0, 0, 1, 1);
              };
              const luminance = () => {
                const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data]
                  .slice(0, 3)
                  .map((value) => value / 255)
                  .map((value) =>
                    value <= 0.04045
                      ? value / 12.92
                      : ((value + 0.055) / 1.055) ** 2.4,
                  );
                return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
              };
              const background: string[] = [];
              for (
                let node: Element | null = tag;
                node;
                node = node.parentElement
              )
                background.unshift(getComputedStyle(node).backgroundColor);
              fill('white');
              background.forEach(fill);
              const back = luminance();
              fill(getComputedStyle(tag).color);
              const text = luminance();
              return {
                label: tag.textContent,
                ratio:
                  (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05),
              };
            });
        const contrast = await panel
          .locator('[data-tone]')
          .evaluateAll(measureContrast);
        expect(contrast.length).toBeGreaterThanOrEqual(width === 390 ? 1 : 2);
        if (width === 1440) {
          await panel.getByRole('tab', { name: '文章库' }).click();
          await panel.getByRole('button', { name: scheduledTitle }).click();
          const tag = panel.locator(
            '[data-selected="true"] [data-tone="warning"]',
          );
          await tag.waitFor();
          const selected = await tag.evaluateAll(measureContrast);
          expect(selected).toHaveLength(1);
          contrast.push(...selected);
        }
        for (const { label, ratio } of contrast)
          expect(ratio, `contrast for ${label}`).toBeGreaterThanOrEqual(4.5);
        await writeFile(
          join(artifacts, `brand-media-${width}-${theme}-contrast.json`),
          JSON.stringify(contrast, null, 2),
        );
        await page.screenshot({
          path: join(artifacts, `brand-media-${width}-${theme}.png`),
          animations: 'disabled',
        });
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'detached' });
        await editor.waitFor();
        await expect.poll(() => launcher.evaluate(focused)).toBe(true);
      } finally {
        await context.close();
        await api.close();
      }
    },
    30_000,
  );

  it.each(['module', 'scope'] as const)(
    'closes immediately after %s revocation and denies stale writes and reopen',
    async (kind) => {
      const { context, frame, editor, panel, openPanel, inspect } =
        await openWorkbench();
      try {
        await openPanel();
        const before = await frame.evaluate(() =>
          window.__carrierProbe!.write(),
        );
        expect(before).toEqual({
          organizationId: 'test-org',
          personId: 'test-person',
          workspaceId: 'test-workspace',
          employeeInstanceId: 'test-employee',
          threadId: 'fixture-thread-036',
        });
        const revoked = await frame.evaluate(
          ({ kind, session }) => {
            const probe = window.__carrierProbe!;
            probe.revoke(kind);
            return { ...probe.witness(), panel: probe.inspect(session).panel };
          },
          { kind, session: processSession },
        );
        expect(revoked).toEqual({ committed: 1, aborted: true, panel: null });
        await panel.waitFor({ state: 'detached' });
        await editor.waitFor();
        await expect(
          frame.evaluate(() => window.__carrierProbe!.write()),
        ).rejects.toThrow('unavailable');
        await expect(
          frame.evaluate(() => window.__carrierProbe!.open()),
        ).rejects.toThrow('unavailable');
        expect((await inspect()).panel).toBeNull();
        expect(
          await frame.evaluate(() => window.__carrierProbe!.witness()),
        ).toEqual({ committed: 1, aborted: true });
        await writeFile(
          join(artifacts, `revoked-${kind}.json`),
          JSON.stringify({ before, revoked, final: await inspect() }, null, 2),
        );
      } finally {
        await context.close();
      }
    },
    25_000,
  );

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'shows the long title and supports Tab, reverse Tab and Escape at %ipx %s',
    async (width, theme) => {
      const { context, page, frame, panel, editor, workbench } =
        await openWorkbench(width, theme);
      try {
        const launcher = workbench.getByRole('button', {
          name: '打开插件',
          exact: true,
        });
        await launcher.focus();
        await page.keyboard.press('Enter');
        await panel.waitFor();
        const back = panel.getByRole('button', {
          name: '返回聊天',
          exact: true,
        });
        const second = panel.getByRole('button', {
          name: '检查键盘焦点',
          exact: true,
        });
        const focused = (node: Element) => node === document.activeElement;
        await expect.poll(() => back.evaluate(focused)).toBe(true);
        await page.keyboard.press('Tab');
        expect(await second.evaluate(focused)).toBe(true);
        await page.keyboard.press('Shift+Tab');
        expect(await back.evaluate(focused)).toBe(true);
        const lines = await panel.getByRole('heading').evaluate((heading) => {
          const range = document.createRange();
          range.selectNodeContents(heading);
          return new Set([...range.getClientRects()].map((rect) => rect.top))
            .size;
        });
        if (width === 390) expect(lines).toBeGreaterThan(1);
        expect(
          await frame.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await frame.waitForFunction(
          (mode) => document.documentElement.style.colorScheme === mode,
          theme,
        );
        await page.screenshot({
          path: join(artifacts, `main-${width}-${theme}.png`),
          animations: 'disabled',
        });
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'detached' });
        await editor.waitFor();
        await expect.poll(() => launcher.evaluate(focused)).toBe(true);
      } finally {
        await context.close();
      }
    },
    25_000,
  );
});
