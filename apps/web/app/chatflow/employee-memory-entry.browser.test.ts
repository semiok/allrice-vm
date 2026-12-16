/** Real tenant/detail/DSH memory UI; synthetic HTTP only, no DB or model. */
import { mkdir, writeFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';
import type { EmployeeMemoryListSchema } from '@allrice/contracts';
import type { z } from 'zod';
import { employeeDetailsFixture } from '../../test/employee-details-fixture';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const now = '2026-11-05T00:00:00.000Z';
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
function detailsFor(instanceId: string) {
  const detail = employeeDetailsFixture();
  detail.profile.instanceId = instanceId;
  detail.content.instanceId = instanceId;
  detail.content.employeeId = instanceId === id(7) ? id(9) : id(19);
  detail.profile.name = instanceId === id(7) ? 'Rice' : '流程哥';
  return detail;
}
const memoryIdFor = (instanceId: string, value: number) =>
  id(value + (instanceId === id(7) ? 0 : 10_000));
function memoryPage(
  instanceId: string,
  active: number,
  pending: number,
  saved?: { summary: string; details: string | null },
): z.infer<typeof EmployeeMemoryListSchema> {
  const row = (n: number, state: 'active' | 'pending') => ({
    id: memoryIdFor(instanceId, 1000 + n + (state === 'pending' ? 100 : 0)),
    summary: `测试记忆 ${n}`,
    hasDetails: false,
    state,
    revision: 1,
    pairDigest: `sha256:${'a'.repeat(64)}`,
    capturedAt: now,
    updatedAt: now,
  });
  const rows = Array.from({ length: active }, (_, n) => row(n, 'active'));
  if (saved)
    rows.unshift({
      ...row(90, 'active'),
      id: memoryIdFor(instanceId, 90),
      summary: saved.summary,
      hasDetails: saved.details !== null,
      pairDigest: `sha256:${'b'.repeat(64)}`,
    });
  return {
    schemaVersion: 2,
    workspaceId: id(4),
    instanceId,
    counts: { active: rows.length, pending },
    nextActiveCursor: null,
    nextPendingCursor: null,
    pageVersion: 'sha256:' + 'a'.repeat(64),
    collectionVersion: 'sha256:' + 'b'.repeat(64),
    active: rows,
    pending: Array.from({ length: pending }, (_, n) => row(n, 'pending')),
  };
}

suite('U1 employee details personal-memory entry', () => {
  let browser: Browser, server: Server, origin: string;
  let deleteOverHttp:
    ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
  const evidence = resolve('.local/met246-memory-entry');
  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const result = await build({
      entryPoints: ['apps/web/test/employee-memory-entry-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/memory-entry-fixture',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
    });
    const assets = new Map<string, Uint8Array>(
      result.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://localhost').pathname;
      if (
        deleteOverHttp &&
        req.method === 'DELETE' &&
        path.startsWith('/api/v1/memories/')
      ) {
        void deleteOverHttp(req, res).catch((error: unknown) =>
          res.destroy(error as Error),
        );
        return;
      }
      const asset = assets.get(path);
      res.setHeader(
        'Content-Type',
        asset
          ? path.endsWith('.css')
            ? 'text/css'
            : 'text/javascript'
          : 'text/html',
      );
      res.end(
        asset ??
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/employee-memory-entry-page.css"><div id="root"></div><script type="module" src="/employee-memory-entry-page.js"></script>',
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { chromium } = createRequire(
      new URL('../../../worker/package.json', import.meta.url),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
    await mkdir(evidence, { recursive: true });
    console.info(`U1 memory-entry evidence: ${evidence}`);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 30_000);

  async function fixture(width: number, mode = '', height = 844) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width < 600,
      isMobile: width < 600,
    });
    page.setDefaultTimeout(5500);
    const reads: string[] = [];
    const clears: Array<{ check: boolean; key: string; version: string }> = [];
    const deletions: unknown[] = [];
    const deleteChecks: unknown[] = [];
    let deleted = false;
    let clearApplied = false;
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const receipt = (body: { idempotencyKey: string }) => ({
      status: 'recorded',
      operationKey: body.idempotencyKey,
    });
    if (mode === 'live-delete') {
      deleteOverHttp = async (req, res) => {
        expect(req.headers.accept).toBe('application/json');
        expect(req.headers['x-allrice-expected-session-id']).toBe(id(100));
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        deletions.push(body);
        await deleteGate;
        deleted = true;
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        res.end(JSON.stringify(receipt(body)));
      };
    }
    let releaseFirstDetail!: () => void;
    const firstDetail = new Promise<void>((resolve) => {
      releaseFirstDetail = resolve;
    });
    let deny = 0,
      detailStatus = 200,
      detailsReads = 0;
    await page.route('**/api/**', async (route) => {
      const request = route.request(),
        url = new URL(request.url()),
        path = url.pathname;
      if (path.endsWith('/content')) {
        const details = detailsFor(path.split('/').at(-2)!);
        detailsReads++;
        if (new URLSearchParams(mode).has('hold-first-details')) {
          if (detailsReads === 1) {
            await firstDetail;
          } else {
            details.profile.expressionStyle = 'exploratory';
          }
          if (detailStatus !== 200)
            return route.fulfill(
              json({ error: { message: '没有权限' } }, detailStatus),
            );
        }
        if (deny || mode === 'disabled')
          details.profile.canManageMemory = false;
        if (mode === 'shared') {
          details.profile.canMaintainPersonal = false;
          details.profile.personalFields = [];
          return route.fulfill(
            json({
              organizationId: id(3),
              userId: id(5),
              visibility: 'shared_only',
              details,
            }),
          );
        }
        return route.fulfill(json(details));
      }
      if (!path.includes('/memories')) return route.fulfill(json({}, 404));
      expect(request.headers()['x-allrice-expected-session-id']).toBe(id(100));
      if (request.method() === 'DELETE') {
        if (mode === 'live-delete') return route.continue();
        const body = request.postDataJSON();
        deletions.push(body);
        await deleteGate;
        if (mode === 'unreceived-delete') return route.abort('failed');
        deleted = true;
        if (mode === 'lost-delete-receipt' || mode === 'pending-delete-check')
          return route.abort('failed');
        return route.fulfill(json(receipt(body)));
      }
      if (path.endsWith('/memories/check')) {
        const body = request.postDataJSON();
        deleteChecks.push(body);
        if (mode === 'native-receipt') {
          expect(body).toEqual({
            instanceId: id(7),
            workspaceId: id(4),
            reference: id(2200),
          });
          return route.fulfill(json({ status: 'applied', current: true }));
        }
        expect(body).toEqual({
          ...(deletions[0] as object),
          memoryId: memoryIdFor(id(7), 1000),
          workspaceId: id(4),
        });
        if (
          mode === 'unreceived-delete' ||
          (mode === 'pending-delete-check' && deleteChecks.length === 1)
        )
          return route.fulfill(json({ status: 'unknown' }));
        return route.fulfill(
          json({
            status: 'applied',
            current: true,
            operationKey: body.idempotencyKey,
          }),
        );
      }
      if (path.endsWith('clear')) {
        const body = request.postDataJSON();
        expect(body.instanceId).toBe(id(7));
        clears.push({
          key: body.idempotencyKey,
          version: body.collectionVersion,
          check: url.searchParams.get('check') === '1',
        });
        if (clears.length === 1) {
          if (mode === 'lost-clear-receipt') clearApplied = true;
          return route.abort('failed');
        }
        return route.fulfill(
          json({
            status: 'applied',
            current: false,
            operationKey: body.idempotencyKey,
          }),
        );
      }
      const target = url.searchParams.get('instanceId')!;
      reads.push(target);
      if (deny) return route.fulfill(json({}, deny));
      if (mode.startsWith('paged')) {
        const list = memoryPage(target, 30, 0);
        const cursor = url.searchParams.get('activeCursor');
        const nextCursor = `${now.replace('Z', '000Z')}/${list.active[17]!.id}`;
        if (cursor) {
          expect(cursor).toBe(nextCursor);
          expect(url.searchParams.get('pageVersion')).toBe(list.pageVersion);
        }
        list.active = url.searchParams.has('search')
          ? []
          : cursor
            ? list.active.slice(18)
            : list.active.slice(0, 18);
        list.nextActiveCursor =
          cursor || url.searchParams.has('search') ? null : nextCursor;
        return route.fulfill(json(list));
      }
      const list = memoryPage(target, 1, 0);
      list.active[0]!.summary = target === id(7) ? '周报偏好' : '另一员工';
      if (clearApplied && target === id(7))
        list.active[0]!.summary = '清空后添加的记忆';
      list.active[0]!.resident = false;
      list.active[0]!.sourceLabel = 'AI 记住';
      list.counts.active = 27;
      list.counts.pending = 2;
      if (path === '/api/v1/memories/' + list.active[0]!.id) {
        const memory = { ...list.active[0]!, details: null };
        if (mode === 'updated') memory.revision++;
        delete memory.resident;
        delete memory.sourceLabel;
        return route.fulfill(json({ schemaVersion: 2, memory }));
      }
      if (mode.includes('states')) {
        const extra = memoryPage(target, 2, 1);
        list.active.push({
          ...extra.active[1]!,
          summary: '周报先列进度',
          sourceLabel: '我添加',
          resident: true,
        });
        list.pending.push({
          ...extra.pending[0]!,
          sourceLabel: '历史草稿',
          resident: false,
        });
      }
      if ((deleted && target === id(7)) || url.searchParams.has('search'))
        list.active = [];
      return route.fulfill(json(list));
    });
    await page.goto(origin + '/?' + mode);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    return {
      page,
      reads,
      button,
      clears,
      deletions,
      deleteChecks,
      releaseDelete,
      detailsReads: () => detailsReads,
      releaseFirstDetail,
      denyDetails: () => {
        detailStatus = 403;
      },
      deny: (status = 403) => {
        deny = status;
      },
    };
  }

  const detailViewports = [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ].flatMap((viewport) =>
    ['light', 'dark'].map((theme) => ({ ...viewport, theme })),
  );

  it.each(detailViewports)(
    'fits the single-column employee detail skeleton at $width × $height ($theme)',
    async ({ width, height, theme }) => {
      const f = await fixture(
        width,
        `hold-first-details&theme=${theme}`,
        height,
      );
      try {
        const skeleton = f.page.getByRole('status', {
          name: '正在加载员工详情',
        });
        await skeleton.waitFor();
        const dialog = f.page.getByRole('dialog');
        const loading = (await dialog.boundingBox())!;
        const avatar = (await skeleton.locator('span').first().boundingBox())!;
        expect(avatar).toMatchObject({ width: 40, height: 40 });
        expect(loading.height).toBeLessThan(300);
        expect(loading.width).toBeLessThanOrEqual(560);
        expect(loading.width).toBeLessThan(width);
        await f.page.screenshot({
          path: resolve(evidence, `profile-loading-${width}-${theme}.png`),
          animations: 'disabled',
        });
        f.releaseFirstDetail();
        await dialog
          .getByRole('heading', { name: 'Rice', exact: true })
          .waitFor();
        await skeleton.waitFor({ state: 'hidden' });
        const loaded = (await dialog.boundingBox())!;
        expect(loaded.width).toBe(loading.width);
        expect(loaded.height).toBeGreaterThanOrEqual(loading.height - 8);
        await f.page.screenshot({
          path: resolve(evidence, `profile-ready-${width}-${theme}.png`),
          animations: 'disabled',
        });
      } finally {
        f.releaseFirstDetail();
        await f.page.close();
      }
    },
  );

  it.each([
    ...detailViewports,
    { width: 1440, height: 720, theme: 'light' },
    { width: 320, height: 440, theme: 'light' },
  ])(
    'pins the title, search, add and clear controls while a paged list scrolls at $width × $height ($theme)',
    async ({ width, height, theme }) => {
      const { page, button } = await fixture(
        width,
        `paged&theme=${theme}`,
        height,
      );
      try {
        await button('员工记忆').click();
        const dialog = page.getByRole('dialog', { name: '员工记忆' });
        const list = dialog.getByRole('region', {
          name: '记忆条目',
          exact: true,
        });
        const rows = list.getByRole('article');
        const search = dialog.getByRole('textbox', { name: '搜索记忆' });
        const clear = button('清空员工记忆');
        await expect.poll(() => rows.count()).toBe(18);
        const controls = [
          dialog,
          dialog.getByRole('heading', { name: '员工记忆', exact: true }),
          dialog.getByText(/会记住你的工作偏好/),
          search,
          button('添加'),
          clear,
        ];
        const positions = () =>
          Promise.all(controls.map((control) => control.boundingBox()));
        const initial = await positions();
        const [popup] = initial;
        expect(popup!.height).toBeCloseTo(Math.min(560, height * 0.75), 0);
        for (const bounds of initial) {
          expect(bounds).not.toBeNull();
          expect(bounds!.y).toBeGreaterThanOrEqual(popup!.y);
          expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(
            Math.min(height, popup!.y + popup!.height),
          );
          expect(bounds!.x).toBeGreaterThanOrEqual(0);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        }
        const offset = () => list.evaluate((element) => element.scrollTop);
        expect(await offset()).toBe(0);
        expect(
          await list.evaluate(
            (element) => element.scrollHeight - element.clientHeight,
          ),
        ).toBeGreaterThan(0);
        await list.hover();
        await page.mouse.wheel(0, 2000);
        await expect.poll(offset).toBeGreaterThan(0);
        expect(await positions()).toEqual(initial);
        await button('加载更多').click();
        await expect.poll(() => rows.count()).toBe(30);
        expect(await positions()).toEqual(initial);
        await list.hover();
        await page.mouse.wheel(0, 2000);
        await expect
          .poll(() =>
            list.evaluate((element) =>
              Math.abs(
                element.scrollHeight - element.clientHeight - element.scrollTop,
              ),
            ),
          )
          .toBeLessThanOrEqual(1);
        expect(await positions()).toEqual(initial);
        await page.screenshot({
          path: resolve(
            evidence,
            `paged-${width}x${height}-${theme}-bottom.png`,
          ),
        });
        await page.mouse.wheel(0, -3000);
        await expect.poll(offset).toBe(0);
        expect(await positions()).toEqual(initial);
        await page.screenshot({
          path: resolve(evidence, `paged-${width}x${height}-${theme}-top.png`),
        });
        await search.fill('未命中');
        await list.getByText('没有找到相关记忆').waitFor();
        expect(await positions()).toEqual(initial);
        await clear.click();
        await dialog.getByRole('button', { name: '确认清空' }).waitFor();
      } finally {
        await page.close();
      }
    },
    30_000,
  );

  it('checks the original native reference from the unknown tool result card', async () => {
    const { page, button, deleteChecks, deletions } = await fixture(
      390,
      'native-receipt',
    );
    try {
      await button('员工记忆 · 结果待核对').click();
      await button('员工记忆 · 已执行').waitFor();
      expect(deleteChecks).toHaveLength(1);
      expect(deletions).toHaveLength(0);
    } finally {
      await page.close();
    }
  });
  it('keeps a delete in flight through dismissal and refresh, and submits it once with the original CAS', async () => {
    const { page, button, deletions, releaseDelete } = await fixture(
      390,
      'live-delete',
    );
    const failed: string[] = [];
    page.on('requestfailed', (request) => {
      if (request.method() === 'DELETE')
        failed.push(request.failure()?.errorText ?? '');
    });
    const completed = page.waitForEvent('requestfinished', {
      predicate: (request) => request.method() === 'DELETE',
    });
    try {
      await button('员工记忆').click();
      const memory = page.getByRole('button', { name: /^周报偏好/ });
      await memory.click();
      await button('删除').click();
      const confirm = button('确认删除');
      await confirm.evaluate((element: HTMLElement) => {
        element.click();
        element.click();
      });
      await expect
        .poll(() => deletions)
        .toEqual([
          expect.objectContaining({
            idempotencyKey: expect.any(String),
            expectedRevision: 1,
            pairDigest: 'sha256:' + 'a'.repeat(64),
          }),
        ]);
      await page.keyboard.press('Escape');
      await page.evaluate(() =>
        window.dispatchEvent(new Event('allrice:memory-changed')),
      );
      await confirm.waitFor();
      expect(await confirm.isDisabled()).toBe(true);
      releaseDelete();
      const response = await (await completed).response();
      expect(response?.status()).toBe(200);
      expect(response?.ok()).toBe(true);
      expect(failed).toEqual([]);
      await page.getByText('还没有员工记忆', { exact: true }).waitFor();
      expect(deletions).toHaveLength(1);
      expect(await memory.count()).toBe(0);
    } finally {
      releaseDelete();
      deleteOverHttp = undefined;
      await page.close();
      await completed.catch(() => {});
    }
  });
  it('checks a lost delete receipt from the original confirmation without sending another DELETE', async () => {
    const { page, button, reads, deletions, deleteChecks, releaseDelete } =
      await fixture(390, 'lost-delete-receipt');
    try {
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^周报偏好/ }).click();
      await button('删除').click();
      await button('确认删除').click();
      const readsBeforeReceipt = reads.length;
      releaseDelete();
      await page.getByText('暂时无法确认操作结果。', { exact: true }).waitFor();
      expect(await button('确认删除').count()).toBe(0);
      expect(reads).toHaveLength(readsBeforeReceipt);
      await page.screenshot({
        path: resolve(evidence, 'delete-check-390.png'),
      });
      await button('核对删除结果').click();
      await page.getByText('还没有员工记忆', { exact: true }).waitFor();
      expect(deletions).toHaveLength(1);
      expect(deleteChecks).toHaveLength(1);
      expect(reads).toHaveLength(readsBeforeReceipt + 1);
    } finally {
      releaseDelete();
      await page.close();
    }
  });
  it('recovers the original delete receipt after a lost response, employee switch and page reload', async () => {
    const { page, button, reads, deletions, deleteChecks, releaseDelete } =
      await fixture(390, 'pending-delete-check');
    try {
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^周报偏好/ }).click();
      await button('删除').click();
      await button('确认删除').click();
      await expect.poll(() => deletions.length).toBe(1);
      await page
        .locator('#switch-target')
        .evaluate((el: HTMLElement) => el.click());
      releaseDelete();
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^另一员工/ }).waitFor();
      expect(deleteChecks).toHaveLength(0);
      const readsBeforeReceipt = [...reads];
      await page.reload();
      await button('员工记忆').click();
      await button('核对删除结果').waitFor();
      expect(deleteChecks).toHaveLength(1);
      expect(reads).toEqual([...readsBeforeReceipt, id(7)]);
      await button('核对删除结果').click();
      await expect.poll(() => deleteChecks.length).toBe(2);
      await button('核对删除结果').waitFor({ state: 'hidden' });
      await page.getByText('还没有员工记忆', { exact: true }).waitFor();
      expect(deleteChecks).toHaveLength(2);
      expect(deletions).toHaveLength(1);
    } finally {
      releaseDelete();
      await page.close();
    }
  });
  it.each([
    { width: 390, height: 844 },
    { width: 320, height: 200 },
  ])(
    'keeps memory rows actionable at $width × $height while deletion needs reconciliation',
    async ({ width, height }) => {
      const { page, button, deletions, deleteChecks, releaseDelete } =
        await fixture(width, 'unreceived-delete', height);
      try {
        await button('员工记忆').click();
        const memory = page.getByRole('button', { name: /^周报偏好/ });
        await memory.click();
        await button('删除').click();
        await button('确认删除').click();
        await expect.poll(() => deletions.length).toBe(1);
        releaseDelete();
        await button('核对删除结果').waitFor();
        await page.reload();
        await button('员工记忆').click();
        await memory.waitFor();
        const list = page.getByRole('region', {
          name: '记忆条目',
          exact: true,
        });
        expect(
          await list.evaluate((element) => element.clientHeight),
        ).toBeGreaterThanOrEqual(44);
        await memory.click();
        await page.getByRole('dialog', { name: '记忆详情' }).waitFor();
        await button('返回记忆列表').click();
        await button('核对删除结果').click();
        await expect.poll(() => deleteChecks.length).toBe(2);
        await memory.waitFor();
        expect(deletions).toHaveLength(1);
      } finally {
        releaseDelete();
        await page.close();
      }
    },
  );
  it('can reach and cancel clear confirmation at 320 × 200', async () => {
    const { page, button, clears } = await fixture(320, '', 200);
    try {
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^周报偏好/ }).click();
      await button('返回记忆列表').click();
      await button('清空员工记忆').click();
      const confirm = button('确认清空');
      await confirm.scrollIntoViewIfNeeded();
      const bounds = await confirm.boundingBox();
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(200);
      await button('取消').click();
      await button('清空员工记忆').waitFor();
      expect(clears).toHaveLength(0);
    } finally {
      await page.close();
    }
  });
  it('restores the original clear key after an employee switch and reload', async () => {
    const { page, button, clears } = await fixture(390, 'lost-clear-receipt');
    try {
      await button('员工记忆').click();
      await button('清空员工记忆').click();
      await button('确认清空').click();
      await button('核对清空结果').waitFor();
      await page
        .locator('#switch-target')
        .evaluate((node: HTMLElement) => node.click());
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^另一员工/ }).waitFor();
      expect(clears).toHaveLength(1);
      await page.reload();
      await button('员工记忆').click();
      await button('核对清空结果').click();
      await expect.poll(() => clears.length).toBe(2);
      await button('核对清空结果').waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: /^清空后添加的记忆/ }).waitFor();
      expect(clears).toHaveLength(2);
      expect(clears[1]).toEqual({ ...clears[0], check: true });
    } finally {
      await page.close();
    }
  });
  it.each([320, 390, 1280])(
    'opens lazily without persona edit rights, protects drafts and restores focus at %d px',
    async (width) => {
      const { page, button, reads, clears } = await fixture(width);
      try {
        const opener = button('员工记忆');
        await opener.waitFor();
        expect(await button('编辑员工').count()).toBe(0);
        expect(reads).toEqual([]);
        const shot = async (name: string) =>
          writeFile(
            resolve(evidence, name + '-' + width + '.png'),
            await page.screenshot(),
          );
        await shot('entry');
        await opener.click();
        await page.getByText(/已归档 ·/).waitFor();
        expect(reads).toEqual([id(7)]);
        await shot('list');
        expect(await page.getByText('核对记忆操作').count()).toBe(0);
        expect(await page.getByLabel('操作标识').count()).toBe(0);
        await button('添加').click();
        const summary = page.getByLabel('一句话', { exact: true });
        await summary.fill('🦊'.repeat(41));
        expect(await button('保存').isDisabled()).toBe(true);
        await summary.fill('🦊'.repeat(40));
        expect(await button('保存').isEnabled()).toBe(true);
        await page.keyboard.press('Escape');
        await button('返回编辑').click();
        expect(await summary.inputValue()).toBe('🦊'.repeat(40));
        await page.keyboard.press('Escape');
        await button('继续编辑').click();
        expect(await summary.inputValue()).toBe('🦊'.repeat(40));
        await button('放弃编辑').click();
        await button('放弃修改').click();
        await page.getByPlaceholder('搜索记忆').fill('未命中');
        await page.getByText('没有找到相关记忆').waitFor();
        await button('清空员工记忆').click();
        await page.getByText(/清空Rice的全部 29 条员工记忆/).waitFor();
        expect(clears).toHaveLength(0);
        await shot('clear');
        expect(
          await page
            .getByRole('dialog')
            .evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        await button('确认清空').click();
        await button('核对清空结果').click();
        await page.getByText('没有找到相关记忆').waitFor();
        expect(clears.map((c) => c.check)).toEqual([false, true]);
        expect(clears[0]!.key).toBe(clears[1]!.key);
        expect(clears[1]!.version).toBe('sha256:' + 'b'.repeat(64));
        await button('返回员工详情').click();
        await expect
          .poll(() => opener.evaluate((el) => el === document.activeElement))
          .toBe(true);
      } finally {
        await page.close();
      }
    },
    30000,
  );
  it.each([320, 390, 1440])(
    'shows one detail layer and returns without saving at %d px',
    async (width) => {
      const { page, button, reads } = await fixture(
        width,
        'states' + (width === 390 ? '&theme=dark' : ''),
      );
      try {
        await button('员工记忆').click();
        const row = page.getByRole('button', { name: /^周报偏好/ });
        await row.waitFor();
        const dialog = page.getByRole('dialog');
        const height = width < 600 ? 40 : 32;
        const controls = async (a: string, b: string) => {
          const boxes = await Promise.all(
            [a, b].map((name) =>
              button(name).evaluate((el) => {
                const r = el.getBoundingClientRect();
                return [
                  parseFloat(getComputedStyle(el, '::before').height),
                  r.y + r.height / 2,
                  r.height,
                ];
              }),
            ),
          );
          expect(boxes[0]).toEqual(boxes[1]);
          expect(boxes[0]![0]).toBe(height);
          if (width < 600) expect(boxes[0]![2]).toBeGreaterThanOrEqual(44);
          return boxes[0]![1];
        };
        const input = await page.getByPlaceholder('搜索记忆').evaluate((el) => {
          const r = el.parentElement!.getBoundingClientRect();
          return [r.height, r.y + r.height / 2];
        });
        expect(input).toEqual([
          height,
          await button('添加').evaluate((el) => {
            const r = el.getBoundingClientRect();
            return r.y + r.height / 2;
          }),
        ]);
        expect(
          await button('添加').evaluate((el) =>
            parseFloat(getComputedStyle(el, '::before').height),
          ),
        ).toBe(height);
        const dots = await dialog.locator('article i').evaluateAll((nodes) =>
          nodes.map((el) => {
            const r = el.getBoundingClientRect(),
              label = el.nextElementSibling!;
            return [
              el.getAttribute('data-state'),
              getComputedStyle(el).borderTopColor,
              Math.abs(
                r.top +
                  r.height / 2 -
                  label.getBoundingClientRect().top -
                  parseFloat(getComputedStyle(label).lineHeight) / 2,
              ),
            ];
          }),
        );
        expect(dots.map((x) => x[0])).toEqual(['folded', 'active', 'pending']);
        expect(dots[1]![1]).not.toBe(dots[0]![1]);
        expect(dots.every((x) => Number(x[2]) <= 1)).toBe(true);
        expect(await dialog.locator('article button').count()).toBe(3);
        await row.click();
        await page.getByText('无详细说明', { exact: true }).waitFor();
        expect(await dialog.count()).toBe(1);
        await page.getByText('已归档', { exact: true }).waitFor();
        expect(await page.getByText('生效中', { exact: true }).count()).toBe(0);
        await controls('删除', '修改');
        for (const label of ['返回记忆详情', '放弃编辑']) {
          await button('修改').click();
          await page.getByRole('dialog', { name: '修改记忆' }).waitFor();
          const summary = page.getByLabel('一句话', { exact: true });
          expect(await summary.inputValue()).toBe('周报偏好');
          const details = page.getByLabel('详细说明（选填）', { exact: true });
          expect(await details.inputValue()).toBe('');
          expect(await button('来源').count()).toBe(0);
          await page.getByText('保存后立即生效', { exact: true }).waitFor();
          await controls('放弃编辑', '保存');
          await summary.fill('未保存变更');
          await details.fill('未保存说明');
          await page.keyboard.press('Escape');
          await button('继续编辑').click();
          expect(await summary.inputValue()).toBe('未保存变更');
          expect(await details.inputValue()).toBe('未保存说明');
          await button(label).click();
          await page.getByRole('dialog', { name: '记忆详情' }).waitFor();
          await page.getByText('周报偏好', { exact: true }).waitFor();
          await page.getByText('无详细说明', { exact: true }).waitFor();
          expect(await dialog.count()).toBe(1);
        }
        await button('删除').click();
        await controls('取消', '确认删除');
        await button('取消').click();
        await button('返回记忆列表').click();
        await row.waitFor();
        await button('清空员工记忆').click();
        await controls('取消', '确认清空');
        expect(reads).toEqual([id(7), id(7)]);
      } finally {
        await page.close();
      }
    },
    30000,
  );
  it('reloads instead of giving a changed detail the previous list status', async () => {
    const { page, button, reads } = await fixture(390, 'updated');
    try {
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^周报偏好/ }).click();
      await page.getByText('记忆已变化，请重新读取。').waitFor();
      await expect.poll(() => reads.length).toBe(3);
      expect(await button('修改').count()).toBe(0);
    } finally {
      await page.close();
    }
  });
  it.each(['shared', 'disabled', 'denied'])(
    'does not read owner data in %s views',
    async (mode) => {
      const { page, button, reads } = await fixture(390, mode);
      try {
        await page
          .getByText(mode !== 'denied' ? 'Rice' : /无法读取这位 AI 员工/)
          .first()
          .waitFor();
        expect(await button('员工记忆').count()).toBe(0);
        expect(reads).toEqual([]);
      } finally {
        await page.close();
      }
    },
  );
  it('rejects a late detail after reopening the same employee and withdraws cached content on denial', async () => {
    const f = await fixture(390, 'hold-first-details');
    const { page } = f;
    const dialog = page.getByRole('dialog');
    const reopen = async () => {
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      await page.locator('#reopen').click();
    };
    try {
      await expect.poll(f.detailsReads).toBe(1);
      await reopen();
      await dialog.getByText('比较方案与取舍', { exact: true }).waitFor();
      expect(f.detailsReads()).toBe(2);
      f.releaseFirstDetail();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expect(
        await dialog.getByText('简洁，结论优先', { exact: true }).count(),
      ).toBe(0);
      expect(
        await dialog.getByText('比较方案与取舍', { exact: true }).count(),
      ).toBe(1);

      f.denyDetails();
      // Let the real scoped query's 60 s freshness window expire before reopening.
      await page.clock.setFixedTime(Date.now() + 61_000);
      await reopen();
      await dialog.getByRole('alert').waitFor();
      expect(f.detailsReads()).toBe(3);
      expect(
        await dialog.getByText('比较方案与取舍', { exact: true }).count(),
      ).toBe(0);
      expect(
        await dialog.getByText('公司核对标准正文', { exact: true }).count(),
      ).toBe(0);
      expect(await f.button('员工记忆').count()).toBe(0);
    } finally {
      f.releaseFirstDetail();
      await page.close();
    }
  });

  it.each([403, 404])(
    'evicts cached employee details after memory access is lost (%d)',
    async (status) => {
      const { page, button, detailsReads, deny } = await fixture(390);
      try {
        const reopen = async () => {
          await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
          await page.locator('#reopen').click();
          await page.getByText('Rice', { exact: true }).first().waitFor();
        };
        await button('员工记忆').waitFor();
        await reopen();
        await button('员工记忆').click();
        await page.getByRole('button', { name: /^周报偏好/ }).waitFor();
        expect(detailsReads()).toBe(1);
        deny(status);
        await page.evaluate(() =>
          window.dispatchEvent(new Event('allrice:memory-changed')),
        );
        await page
          .getByRole('dialog', { name: '员工记忆' })
          .waitFor({ state: 'detached' });
        await reopen();
        expect(detailsReads()).toBe(2);
        expect(await button('员工记忆').count()).toBe(0);
      } finally {
        await page.close();
      }
    },
    20000,
  );
  it('refreshes only the selected employee on a scoped change', async () => {
    const { page, button, reads } = await fixture(390);
    try {
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^周报偏好/ }).waitFor();
      const current = {
        workspaceId: id(4),
        instanceId: id(7),
        scopeId: [id(3), id(4), id(5)].join('/'),
      };
      const dispatch = (detail: typeof current) =>
        page.evaluate(async (detail) => {
          window.dispatchEvent(
            new CustomEvent('allrice:memory-changed', { detail }),
          );
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        }, detail);
      for (const changed of [
        { workspaceId: id(14) },
        { instanceId: id(17) },
        { scopeId: 'another-login' },
      ]) {
        await dispatch({ ...current, ...changed });
      }
      expect(reads).toEqual([id(7)]);
      await dispatch(current);
      await expect.poll(() => reads.length).toBe(2);
      expect(reads).toEqual([id(7), id(7)]);
    } finally {
      await page.close();
    }
  }, 15000);
  it('retires the former selection and clears open private data on denial', async () => {
    const { page, button, reads, deny } = await fixture(390);
    try {
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^周报偏好/ }).waitFor();
      await page
        .locator('#switch-target')
        .evaluate((el: HTMLElement) => el.click());
      await page.getByText('流程哥', { exact: true }).waitFor();
      await button('员工记忆').click();
      await page.getByRole('button', { name: /^另一员工/ }).waitFor();
      expect(reads).toEqual([id(7), id(17)]);
      await button('添加').click();
      await page.getByLabel('一句话', { exact: true }).fill('受保护的草稿');
      deny();
      await page.evaluate(() =>
        window.dispatchEvent(new Event('allrice:memory-changed')),
      );
      await page
        .getByRole('dialog', { name: '新增记忆' })
        .waitFor({ state: 'detached' });
      expect(await button('员工记忆').count()).toBe(0);
      expect(await page.getByText(/另一员工|周报偏好/).count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 20000);
});
