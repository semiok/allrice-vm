import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, type Browser, type Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots';
import { startInstalledProfile } from './installed-profile';
import { documentSession } from './native-history.mjs';
import { writeEmployeePanelsFixture } from './employee-panels-fixture';
import {
  createSyntheticPanelsData,
  panelsClock,
} from './fixtures/employee-panels/data';
import { createSidebarFixtureData } from './fixtures/sidebar-data.mjs';

import { openSessionPanel, subagentPanel } from './child-pane.browser-cases';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const title =
  '699378a4ab37d6c0db879f6ec20939a52d717fceb9ae367e2b1bc69071e50b32_opt.webp';
const deliveryTitle = 'a81b392e' + title.slice(8);
const sample = Array.from(
  { length: 40 },
  (_, i) =>
    `第 ${i + 1} 条\u3000核对销售明细。按订单所属区域汇总各项金额，核对产品交付时间和客户信息。`,
).join('\n\n');

suite('mobile employee shell in the installed native profile', () => {
  let browser: Browser,
    host: Awaited<ReturnType<typeof startInstalledProfile>>,
    artifacts: string;
  beforeAll(async () => {
    const parent = resolve(
      process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ?? tmpdir(),
    );
    await mkdir(parent, { recursive: true });
    artifacts = await mkdtemp(join(parent, 'mobile-shell-'));
    console.info('Mobile shell evidence', artifacts);
    host = await startInstalledProfile(
      await writeEmployeePanelsFixture(artifacts),
      {
        mobileHistory: true,
        fixtureGlobals: { __mobileShell: createSidebarFixtureData() },
      },
    );
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
    });
  }, 180000);
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      await host?.close();
    }
  });

  it('groups the closing delivery, keeps the archive last and opens the original occurrence', async () => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    try {
      await page.goto(host.authUrl);
      const entry = page.locator('[aria-label="工作台入口"]');
      const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
      await proceed.or(entry).first().waitFor();
      if (await proceed.isVisible()) await proceed.click();
      await entry.waitFor();
      await page.evaluate(
        (id) => window.__allricePanelsIntegration!.openSession(id),
        documentSession as SessionIdOf,
      );
      const group = page.locator('[data-allrice-delivery-groups]');
      await group.waitFor();
      const names = () =>
        group
          .locator('button[aria-label^="查看详情 "]')
          .evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute('aria-label')),
          );
      const files = [
        '查看详情 report.docx',
        '查看详情 figure.png',
        '查看详情 data.csv',
        '查看详情 structure.cif',
      ];
      expect(await names()).toEqual(files);
      expect(await group.locator('[data-presented-file]').count()).toBe(4);
      expect(
        await group.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBe(0);
      const bounds = await group.boundingBox();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
      expect(
        await page.locator('[data-presented-files-row]:visible').count(),
      ).toBe(0);
      await group.getByRole('button', { name: '查看全部 5 项' }).click();
      expect(await names()).toEqual([...files, '查看详情 archive.zip']);
      await group.getByRole('button', { name: '查看详情 report.docx' }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () => window.__allricePanelsIntegration!.evidence().activeContent,
          ),
        )
        .toBe(
          `dsh-resource://allrice-delivery-version/${documentSession}/14/4`,
        );
    } finally {
      await page.close();
    }
  });

  it.each([
    { width: 390, touch: false },
    { width: 1440, touch: false },
    { width: 1280, touch: false },
    { width: 390, touch: true },
  ])(
    'keeps navigation, read-only history and document actions reachable at $width px (touch=$touch)',
    async ({ width, touch }) => {
      const mobile = width < 768;
      const height = mobile ? 844 : 900;
      const page = await browser.newPage({
        viewport: { width, height },
        deviceScaleFactor: 1,
        hasTouch: touch,
        isMobile: touch,
        timezoneId: 'UTC',
        reducedMotion: 'reduce',
      });
      page.setDefaultTimeout(10000);
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      const duplicateReturn = page.getByText('返回对话', { exact: true });
      const right = page.locator(
        '[data-sidebar-right-panel][data-sidebar-right-open]:visible',
      );
      const collapse = right.getByRole('button', {
        name: '收起右侧边栏',
        exact: true,
      });
      const corner = page.locator('[data-sidebar-right-expand]:visible');
      const catalog = page.locator(
        'header[data-window-drag] [data-session-panel-toggle]',
      );
      const entry = page.locator('[aria-label="工作台入口"]');
      const settle = async () =>
        page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
      const shots = async (state: string) => {
        for (const theme of ['light', 'dark'] as const) {
          await page.mouse.move(1, 405);
          await page.evaluate(
            (mode) => window.__allricePanelsIntegration!.setTheme(mode),
            theme,
          );
          await settle();
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBe(width);
          if (process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR)
            await page.screenshot({
              path: join(
                artifacts,
                `${touch ? 'touch-' : ''}${width}-${theme}-${state}.png`,
              ),
              animations: 'disabled',
            });
        }
      };
      const reachable = async (el: Locator) => {
        await el.waitFor();
        expect(
          await el.evaluate((n) => {
            const r = n.getBoundingClientRect();
            return (
              r.left >= 0 &&
              r.right <= innerWidth &&
              n.contains(
                document.elementFromPoint(
                  r.left + r.width / 2,
                  r.top + r.height / 2,
                ),
              )
            );
          }),
        ).toBe(true);
      };
      const close = async () => {
        await reachable(collapse);
        if (touch) await collapse.tap();
        else if (mobile) await collapse.press('Enter');
        else await collapse.click();
        await right.waitFor({ state: 'detached' });
        await page
          .locator('[data-dockkit-strip]:visible')
          .waitFor({ state: 'hidden' });
        await reachable(corner);
        if (mobile) {
          await settle();
          expect(
            await corner.evaluate((n) => n === document.activeElement),
          ).toBe(true);
        }
      };
      try {
        await page.addInitScript((clock) => {
          Date.now = () => Date.parse(clock);
        }, panelsClock);
        const data = createSyntheticPanelsData();
        data.catalog.references[0]!.fileName = title;
        data.files.files[0]!.fileName = deliveryTitle;
        // The host syncs its theme in the background. Track every AllRice
        // request and any direct download during name inspection.
        const requests: string[] = [];
        page.on('download', (download) => requests.push(download.url()));
        await page.route('**/api/v1/**', async (route) => {
          const p = new URL(route.request().url()).pathname;
          requests.push(p);
          if (p.endsWith('/preview'))
            return route.fulfill({
              json: {
                kind: 'text',
                text: sample,
                mediaType: 'text/plain',
                offset: 1,
                lines: 79,
                eof: true,
              },
            });
          if (p.endsWith('/publications'))
            return route.fulfill({ json: data.catalog });
          if (p.endsWith('/files')) return route.fulfill({ json: data.files });
          return route.fulfill({ status: 404, json: {} });
        });
        await page.goto(host.authUrl);
        const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
        await proceed.or(entry).first().waitFor();
        if (await proceed.isVisible()) await proceed.click();
        await page.waitForFunction(
          () => window.__allricePanelsIntegration?.evidence().nativeInputReady,
        );
        await page.evaluate(async () => {
          const owner = window.__allricePanelsIntegration!;
          await owner.clearInput();
          await owner.renameSession(
            '核对销售记录并计算合计，整理每个部门本季度交付成果和工作参考资料',
          );
        });
        if (!mobile)
          await page
            .getByRole('button', { name: '收起侧边栏', exact: true })
            .click();
        const card = page.locator('[data-presented-file]');
        await card.waitFor();
        await settle();
        const mainFlow = page
          .locator('[data-chat-flow]:not([data-sidebar-right-panel] *)')
          .first();
        const mainPadding = await mainFlow.evaluate(
          (node) => getComputedStyle(node.parentElement!).paddingInlineStart,
        );
        expect(Number.parseFloat(mainPadding)).toBeGreaterThan(0);
        const board = page.getByRole('button', {
          name: '打开科研评审板',
          exact: true,
        });
        expect(await board.count()).toBe(0);
        const actions = card.getByRole('button', {
          name: /^(科研评审板|查看详情)$/,
        });
        expect(await actions.count()).toBe(2);
        await reachable(catalog);
        await reachable(corner);
        if (mobile) {
          const titleBox = (await page
            .getByRole('navigation', { name: '会话层级' })
            .getByText(/^核对销售记录/)
            .boundingBox())!;
          expect(titleBox.width).toBeGreaterThan(0);
          expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(
            (await catalog.boundingBox())!.x,
          );
          expect(
            await catalog.evaluate((n) =>
              Array.from(n.querySelectorAll('svg')).every((icon) => {
                if (icon.closest('[data-collapsed]')) return true;
                const box = icon.getBoundingClientRect();
                const button = n.getBoundingClientRect();
                return box.left >= button.left && box.right <= button.right;
              }),
            ),
          ).toBe(true);
          if (touch)
            expect(
              await page.evaluate(() => matchMedia('(hover: none)').matches),
            ).toBe(true);
          const table = page
            .locator('[data-conversation-content] .md-table-wide')
            .first();
          const metrics = await table.evaluate((n) => {
            const overflow = getComputedStyle(n).overflowX;
            n.scrollLeft = n.scrollWidth;
            const traveled = n.scrollLeft;
            n.scrollLeft = 0;
            return { overflow, traveled };
          });
          expect(['scroll', 'auto']).toContain(metrics.overflow);
          expect(metrics.traveled).toBeGreaterThan(0);
          for (const control of await entry.getByRole('button').all())
            await reachable(control);
          const a = (await actions.first().boundingBox())!,
            b = (await actions.last().boundingBox())!;
          expect(b.x - a.x - a.width).toBeGreaterThanOrEqual(4);
          expect((await card.boundingBox())!.height).toBeGreaterThan(60);
          for (const action of await actions.all()) await reachable(action);
        }
        await shots('chat');
        if (mobile && !touch) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', {
            insets: { bottom: 34 },
          });
          await settle();
          const seat = page.locator(
            '[data-conversation-content] [data-composer-seat]:visible',
          );
          expect(
            await seat.evaluate((n) => getComputedStyle(n).paddingBottom),
          ).toBe('34px');
          const rect = (await seat.boundingBox())!;
          expect(rect.y + rect.height).toBeLessThanOrEqual(height);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
          await cdp.detach();
        }
        const menu = page
          .getByRole('button', { name: '展开侧边栏', exact: true })
          .first();
        await menu.click();
        const dismiss = page
          .getByRole('button', { name: '收起侧边栏', exact: true })
          .first();
        await reachable(dismiss);
        if (mobile) {
          expect(
            await page.evaluate(() => {
              window.scrollTo(60, 60);
              return [
                window.scrollX,
                window.scrollY,
                getComputedStyle(document.body).overflow,
              ];
            }),
          ).toEqual([0, 0, 'hidden']);
          const previous = await catalog.boundingBox();
          if (previous)
            expect(
              await catalog.evaluate((n) => {
                const r = n.getBoundingClientRect();
                return n.contains(
                  document.elementFromPoint(
                    r.x + r.width / 2,
                    r.y + r.height / 2,
                  ),
                );
              }),
            ).toBe(false);
        }
        await shots('drawer');
        await dismiss.click();
        await reachable(catalog);
        await openSessionPanel(page);
        const tree = subagentPanel(page);
        if (!mobile) await tree.locator('[data-activity-row]').first().hover();
        await (
          mobile
            ? tree.locator('[data-activity-row] > button').first()
            : tree.locator('[data-subagent-open-aside]')
        ).click();
        const child = right.locator('[data-sidebar-chat]');
        const status = child
          .getByRole('status')
          .filter({ hasText: '只读会话' });
        await status.waitFor();
        await child.getByText('保留任务原文 Your parent agent id').waitFor({
          state: 'attached',
        });
        expect(
          await child.getByText(/Before you finish, send your result/).count(),
        ).toBe(0);
        const scroller = child.locator('[data-conversation-scroll]').first();
        const flow = scroller.locator('[data-chat-flow]').first();
        await flow.waitFor();
        expect(
          await flow.evaluate((n) => {
            const scrollport = n.closest('[data-conversation-scroll]')!;
            const content = n.getBoundingClientRect();
            const bounds = scrollport.getBoundingClientRect();
            return {
              padding: getComputedStyle(n.parentElement!).paddingInlineStart,
              offset: Math.round(content.left - bounds.left),
              overflows:
                content.right > bounds.right ||
                scrollport.scrollWidth > scrollport.clientWidth,
            };
          }),
        ).toEqual({
          padding: mainPadding,
          offset: Math.round(Number.parseFloat(mainPadding)),
          overflows: false,
        });
        await expect
          .poll(() => scroller.evaluate((n) => n.scrollHeight - n.clientHeight))
          .toBeGreaterThan(0);
        const bottom = (await status.boundingBox())!.y;
        await scroller.evaluate((n) => {
          n.scrollTop = (n.scrollHeight - n.clientHeight) / 2;
        });
        await settle();
        expect(
          await scroller.evaluate(
            (n) =>
              n.scrollTop > 0 && n.scrollTop < n.scrollHeight - n.clientHeight,
          ),
        ).toBe(true);
        expect((await status.boundingBox())!.y).toBeCloseTo(bottom, 0);
        await scroller.evaluate((n) => {
          n.scrollTop = n.scrollHeight * 0.425;
        });
        await settle();
        const box = (await right.boundingBox())!;
        if (mobile) {
          expect(box).toEqual({ x: 0, y: 0, width, height });
          expect(
            await page
              .locator('[data-rightbar-col]')
              .evaluate((n) => getComputedStyle(n).position),
          ).toBe('static');
          await reachable(collapse);
          expect(
            await right.locator('[data-sidebar-right-mode]').isVisible(),
          ).toBe(false);
          expect(
            await right.locator('[data-dockkit-split-button]').isVisible(),
          ).toBe(false);
        } else {
          expect(box.width).toBeLessThan(width);
          await reachable(right.locator('[data-sidebar-right-mode]'));
        }
        expect(await duplicateReturn.count()).toBe(0);
        expect(
          await status.evaluate((n) => getComputedStyle(n).backgroundColor),
        ).toMatch(/^rgb\(/);
        expect(
          await child
            .locator('textarea:visible,[contenteditable=true]:visible')
            .count(),
        ).toBe(0);
        expect((await status.boundingBox())!.y).toBeGreaterThan(height - 65);
        await shots('child');
        if (mobile && !touch) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', {
            insets: { bottom: 34 },
          });
          await settle();
          expect(
            await child
              .locator('[data-composer-seat]')
              .evaluate((el) => getComputedStyle(el).paddingBottom),
          ).toBe('34px');
          expect((await status.boundingBox())!.y).toBeCloseTo(bottom - 34, 0);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
          await cdp.detach();
        }
        if (mobile) {
          for (const compactWidth of [740, width]) {
            await page.setViewportSize({ width: compactWidth, height });
            await settle();
            await reachable(collapse);
            expect(await right.boundingBox()).toEqual({
              x: 0,
              y: 0,
              width: compactWidth,
              height,
            });
            const split = right.locator('[data-dockkit-split-button]');
            expect(
              await split.evaluate((n) => {
                const wrapper = n.parentElement!;
                wrapper.focus();
                if (document.activeElement === wrapper) return true;
                (n as HTMLElement).focus();
                return document.activeElement === n;
              }),
            ).toBe(false);
          }
        }
        await close();
        for (const [label, state, name] of [
          ['企业资料', 'materials', title],
          ['交付成果', 'delivery', deliveryTitle],
        ] as const) {
          await entry
            .getByRole('button', { name: new RegExp('^' + label) })
            .click();
          const row = right
            .getByText(name, { exact: true })
            .filter({ visible: true })
            .first();
          await row.waitFor();
          if (mobile && state === 'materials') {
            const listTop = (await collapse.boundingBox())!.y;
            await page.evaluate(() => {
              const v = window.visualViewport!;
              Object.defineProperties(v, {
                height: { configurable: true, value: 500 },
                offsetTop: { configurable: true, value: 44 },
              });
              v.dispatchEvent(new Event('resize'));
            });
            await expect
              .poll(async () => (await collapse.boundingBox())!.y)
              .toBe(listTop + 44);
            await reachable(collapse);
            await page.evaluate(() => {
              const v = window.visualViewport!;
              Reflect.deleteProperty(v, 'height');
              Reflect.deleteProperty(v, 'offsetTop');
              v.dispatchEvent(new Event('resize'));
            });
            await expect
              .poll(async () => (await collapse.boundingBox())!.y)
              .toBe(listTop);
          }
          await shots(state + '-list');
          await row.click();
          const toolbar = right.locator(
            'header[aria-label="文件操作"]:visible',
          );
          const back = right.getByRole('button', {
            name: '‹ ' + label,
            exact: true,
          });
          await right
            .getByText(/第 1 条\u3000核对销售明细/)
            .first()
            .waitFor();
          await reachable(back);
          const origin = (await back.boundingBox())!;
          const backStyle = await back.evaluate((button) => {
            const style = getComputedStyle(button);
            const bar = button.parentElement!;
            return {
              fontSize: style.fontSize,
              gap: style.gap,
              barWidth: bar.getBoundingClientRect().width,
              barHeight: bar.getBoundingClientRect().height,
              divider: getComputedStyle(bar).borderBottomWidth,
            };
          });
          expect(backStyle).toMatchObject({
            fontSize: '14px',
            gap: '4px',
            barHeight: touch ? 45 : 36,
            divider: '1px',
          });
          expect(origin.width).toBeLessThan(backStyle.barWidth / 2);
          expect(origin.height).toBeGreaterThanOrEqual(touch ? 44 : 32);
          const arrowIcon = back.locator('svg');
          const arrow = (await arrowIcon.boundingBox())!;
          const paintedLeft = (icon: Locator) =>
            icon.evaluate((element) => {
              const svg = element as SVGSVGElement;
              return new DOMPoint(svg.getBBox().x, 0).matrixTransform(
                svg.getScreenCTM()!,
              ).x;
            });
          // SVG getBBox excludes the chevron's 1px stroke.
          expect((await paintedLeft(arrowIcon)) - 0.5).toBeCloseTo(
            await paintedLeft(toolbar.locator('svg').first()),
            0,
          );
          expect(arrow.y + arrow.height / 2).toBeCloseTo(
            origin.y + origin.height / 2,
            0,
          );
          expect(
            (await toolbar.boundingBox())!.y - origin.y,
          ).toBeLessThanOrEqual(touch ? 45 : 38);
          const path = toolbar.locator('[data-path-clipped]');
          await path.waitFor();
          expect(await path.textContent()).toBe(name);
          expect(await path.getAttribute('title')).toBe(name);
          const download = toolbar.locator('[aria-label="下载"]');
          await download.focus();
          expect(
            await download.evaluate((n) => {
              if (n !== document.activeElement) return null;
              const id = n.getAttribute('aria-describedby');
              return id && document.getElementById(id)?.textContent;
            }),
          ).toBe(name);
          await download.blur();
          const fileLabel = await path.evaluate((n) => ({
            mask: getComputedStyle(n).maskImage,
            gap:
              n.getBoundingClientRect().left -
              n.previousElementSibling!.getBoundingClientRect().right,
          }));
          expect(fileLabel.mask).toContain('linear-gradient');
          expect(fileLabel.gap).toBeGreaterThanOrEqual(12);
          const requestCount = requests.length;
          const dialog = page.getByRole('dialog', { name: '文件名' });
          const fullName = dialog.getByText(name, { exact: true });
          const active = () =>
            path.evaluate((n) => n === document.activeElement);
          for (const keyboard of [false, true]) {
            if (keyboard) {
              await back.focus();
              // A masked label can report a solid outline while painting none.
              // Compare the empty strip immediately below the filename row.
              const clip = await path.evaluate((n) => {
                const row = n.parentElement!.getBoundingClientRect();
                return {
                  x: Math.floor(row.left + row.width / 2),
                  y: Math.ceil(row.bottom),
                  width: 32,
                  height: 4,
                };
              });
              const unfocused = await page.screenshot({ clip });
              await page.keyboard.press('Tab');
              expect(await active()).toBe(true);
              expect((await page.screenshot({ clip })).equals(unfocused)).toBe(
                false,
              );
              await shots(state + '-focus');
              await page.keyboard.press('Enter');
            } else if (touch) await path.tap();
            else await path.click();
            await reachable(fullName);
            expect(
              await fullName.evaluate((n) => n.scrollWidth <= n.clientWidth),
            ).toBe(true);
            if (keyboard) await page.keyboard.press('Escape');
            else {
              await shots(state + '-name');
              const closeName = dialog.getByRole('button', { name: '关闭' });
              if (touch) await closeName.tap();
              else await closeName.click();
            }
            await dialog.waitFor({ state: 'hidden' });
            await settle();
            expect(await active()).toBe(true);
            expect(requests.slice(requestCount)).toEqual([]);
          }
          await path.blur();
          await shots(state);
          const before = (await toolbar.boundingBox())!;
          await toolbar.evaluate((el) => {
            el.parentElement!.parentElement!.scrollTop = 355;
          });
          await settle();
          expect((await toolbar.boundingBox())!.y).toBeLessThan(
            before.y - before.height,
          );
          expect(await back.boundingBox()).toEqual(origin);
          await shots(state + '-scroll');
          await back.click();
          await toolbar.waitFor({ state: 'hidden' });
          await row.waitFor();
          if (touch) {
            // The existing annual report fits in landscape only.
            const report = data.catalog.references[3]!.fileName;
            await right
              .getByText(report, { exact: true })
              .filter({ visible: true })
              .click();
            await right
              .getByText(/第 1 条\u3000核对销售明细/)
              .first()
              .waitFor();
            const beforeResize = requests.length;
            for (const escape of [true, false]) {
              await path.waitFor();
              if (escape) await path.press('Space');
              else await path.tap();
              await reachable(dialog.getByText(report, { exact: true }));
              await page.setViewportSize({ width: 740, height: 390 });
              const fitted = toolbar.locator(
                '[data-path-label]:not([data-path-clipped]):not([tabindex])',
              );
              await fitted.waitFor();
              expect(await fitted.getAttribute('role')).toBeNull();
              if (escape) await page.keyboard.press('Escape');
              else await dialog.getByRole('button', { name: '关闭' }).tap();
              await dialog.waitFor({ state: 'hidden' });
              await settle();
              expect(
                await download.evaluate((n) => n === document.activeElement),
              ).toBe(true);
              await page.keyboard.press('Tab');
              expect(
                await toolbar.evaluate(
                  (n) =>
                    n.contains(document.activeElement) &&
                    document.activeElement?.getAttribute('aria-label'),
                ),
              ).toBe(state === 'materials' ? '复制链接' : '收藏');
              expect(requests.slice(beforeResize)).toEqual([]);
              await page.setViewportSize({ width, height });
            }
            await back.click();
            await toolbar.waitFor({ state: 'hidden' });
          }
          await close();
        }
        if (!mobile) {
          // Restored desktop columns keep their tabs when the viewport narrows.
          await entry.getByRole('button', { name: /^企业资料/ }).click();
          await right.locator('[data-dockkit-split-button]').click();
          const second = right.locator(
            '[data-dockkit-host="dock"][data-dockkit-column="1"]:visible',
          );
          const note = second.getByText('员工交付的文件和你在对话中上传的文件');
          await note.waitFor();
          await page.setViewportSize({ width: 390, height: 844 });
          await settle();
          await reachable(collapse);
          expect(await duplicateReturn.count()).toBe(0);
          const strip = second.locator('[data-dockkit-strip]');
          expect(
            await strip.evaluate((n) =>
              parseFloat(getComputedStyle(n).paddingLeft),
            ),
          ).toBeLessThan(20);
          expect(
            await note.evaluate((n) => {
              const card = n.closest('button')!.getBoundingClientRect();
              const box = n.getBoundingClientRect();
              return (
                box.top >= card.top &&
                box.bottom <= card.bottom &&
                box.right <= card.right
              );
            }),
          ).toBe(true);
          await close();
        }
        expect(errors).toEqual([]);
      } catch (error) {
        console.error(errors);
        await page.screenshot({
          path: join(
            artifacts,
            `failure-${width}-${touch ? 'touch' : 'mouse'}.png`,
          ),
        });
        throw error;
      } finally {
        await page.close();
      }
    },
    60000,
  );
});
