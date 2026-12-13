import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('Platform tenant feedback', () => {
  it('reads the associated question and saves the follow-up with its reviewed version', async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const result = await build({
      stdin: {
        sourcefile: 'tenant-feedback-page.tsx',
        resolveDir: resolve('apps/web'),
        loader: 'tsx',
        contents: `
          import { createRoot } from 'react-dom/client';
          import { TenantFeedback } from './app/runtime-console/tenant-feedback';
          import './app/dsh-upstream/design-platform.css';
          import './app/dsh-upstream/base.css';
          import '@allrice/ui/tokens.css';
          createRoot(document.getElementById('root')).render(<TenantFeedback />);
        `,
      },
      bundle: true,
      jsx: 'automatic',
      platform: 'browser',
      write: false,
      outdir: '/unused-tenant-feedback',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    });
    const server = createServer((request, response) => {
      const ext =
        request.url === '/app.js'
          ? '.js'
          : request.url === '/app.css'
            ? '.css'
            : undefined;
      response.setHeader(
        'content-type',
        ext === '.js'
          ? 'text/javascript'
          : ext === '.css'
            ? 'text/css'
            : 'text/html; charset=utf-8',
      );
      response.end(
        ext
          ? result.outputFiles.find((file: { path: string }) =>
              file.path.endsWith(ext),
            ).contents
          : '<meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
      );
    });
    const { chromium } = createRequire(resolve('apps/worker/package.json'))(
      'playwright-core',
    );
    const browser: Browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
    try {
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const port = (server.address() as { port: number }).port;
      const page = await browser.newPage();
      const failures: string[] = [];
      page.on('pageerror', (error: Error) => failures.push(error.message));
      const feedback = {
        id: 'feedback-1',
        organization_name: '测试租户',
        workspace_name: '测试空间',
        actor_name: '测试用户',
        employee_name: 'Rice',
        employee_version: 1,
        category: 'task-result',
        helpful: true,
        response_preview: '报告正文',
        reason: '请补充数据来源',
        updated_at: '2026-12-01T10:00:00.000Z',
        review_status: 'new',
        review_note: '',
        version: 'receipt-version-1',
        question: '制作一份报告',
        answer: '报告正文',
        model: 'synthetic',
        run_id: 'run-1',
        session_id: 'session-1',
        run_status: 'succeeded',
      };
      const writes: unknown[] = [];
      await page.route('**/api/v1/admin/tenant-feedback?**', (route) =>
        route.fulfill({
          json: {
            items: [feedback],
            organizations: [],
            employees: [],
            total: 1,
            pending: 0,
          },
        }),
      );
      await page.route(
        '**/api/v1/admin/tenant-feedback/feedback-1',
        (route) => {
          if (route.request().method() === 'PATCH') {
            const body = route.request().postDataJSON();
            writes.push(body);
            Object.assign(feedback, {
              review_status: body.status,
              review_note: body.note,
              version: 'receipt-version-2',
            });
          }
          return route.fulfill({ json: { feedback } });
        },
      );

      await page.goto(`http://127.0.0.1:${port}`);
      await page.getByRole('button', { name: /测试租户 · 测试用户/ }).click();
      await page.getByRole('heading', { name: '对应问题' }).waitFor();
      await page.getByText('制作一份报告', { exact: true }).waitFor();
      const status = page.getByRole('combobox', {
        name: '反馈处理状态',
        exact: true,
      });
      const note = page.getByRole('textbox', { name: '处理备注' });
      await status.selectOption('resolved');
      await note.fill('已补充来源规则');
      await page.getByRole('button', { name: '保存处理记录' }).click();
      await expect
        .poll(() => writes)
        .toEqual([
          {
            ifVersion: 'receipt-version-1',
            status: 'resolved',
            note: '已补充来源规则',
          },
        ]);
      const reread = page.getByRole('button', {
        name: '刷新反馈',
        exact: true,
      });
      await expect.poll(() => reread.isEnabled()).toBe(true);
      const detailReloaded = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          response.url().endsWith('/tenant-feedback/feedback-1'),
      );
      await reread.click();
      await detailReloaded;
      await expect.poll(() => status.inputValue()).toBe('resolved');
      expect(await note.inputValue()).toBe('已补充来源规则');
      expect(failures).toEqual([]);
    } finally {
      await browser.close();
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((done) => server.close(() => done()));
    }
  }, 30_000);
});
