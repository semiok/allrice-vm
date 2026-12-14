import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Locator, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  brandMediaModule,
  brandMediaRelease,
  EmployeeInstanceSchema,
  EmployeeInstanceProfileSchema,
} from '@allrice/contracts';
import { employeeDetailsFixture } from '../../../apps/web/test/employee-details-fixture';
import { createBrowserArtifacts } from './browser-artifacts';
import { startInstalledProfile } from './installed-profile';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const time = '2026-11-05T00:00:00.000Z';
declare global {
  interface Window {
    __u3EmployeeManagement?: {
      open(): void;
      theme(mode: 'light' | 'dark'): void;
      closeTopModal(): void;
      reactVersion: string;
    };
  }
}

async function startEmployeeProfile() {
  const directory = await mkdtemp(join(tmpdir(), 'employee-u3-'));
  try {
    const result = await build({
      entryPoints: [
        fileURLToPath(
          new URL('./fixtures/ui-library-employees.tsx', import.meta.url),
        ),
      ],
      bundle: true,
      write: false,
      outdir: directory,
      jsx: 'automatic',
      format: 'cjs',
      platform: 'browser',
      external: [
        'react',
        'react-dom',
        'react/jsx-runtime',
        '@deepseek-ai/dsh-client-ui-primitives',
      ],
      define: { 'process.env.NODE_ENV': '"production"' },
      target: 'es2022',
    });
    const js = result.outputFiles.find((file) =>
      file.path.endsWith('.js'),
    )?.text;
    const css = result.outputFiles.find((file) =>
      file.path.endsWith('.css'),
    )?.text;
    if (!js || !css) throw Error('Missing native employee fixture bundle');
    const target = join(directory, 'employee-client.js');
    await writeFile(
      target,
      `window.__ModuleLoader__.load({
      id: '@allrice/composition-test-fixture',
      factory: (require) => {
        const module = { exports: {} };
        ((module, exports) => { ${js} })(module, module.exports);
        const apply = module.exports.apply;
        return { ...module.exports, apply(ctx) {
          ctx.effect(() => {
            const style = document.createElement('style');
            style.textContent = ${JSON.stringify(css)};
            document.head.appendChild(style);
            return () => style.remove();
          });
          apply(ctx);
        }};
      },
    });`,
    );
    return await startInstalledProfile(pathToFileURL(target), {
      expectedDshVersion: '0.2.1-rc.2',
      stockLayout: true,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function routeDirectory(page: Page) {
  const details = employeeDetailsFixture();
  details.profile.editableFields =
    EmployeeInstanceProfileSchema.keyof().options;
  details.profile.canArchive = true;
  const instance = EmployeeInstanceSchema.parse({
    id: id(7),
    assignmentId: id(6),
    organizationId: id(3),
    workspaceId: id(4),
    ownerId: id(5),
    source: details.profile.source,
    creationSource: { kind: 'tenant_version', employeeVersionId: id(8) },
    kind: 'general',
    revision: 2,
    profile: {},
    createdAt: time,
    updatedAt: time,
    archivedAt: null,
  });
  const archived = {
    ...instance,
    id: id(17),
    kind: 'custom',
    profile: {
      name: '财务助手',
      appearance: {
        avatarType: 'initials',
        avatarValue: '财',
        accentColor: 'teal',
      },
    },
    archivedAt: time,
  };
  const hidden = {
    ...archived,
    id: id(18),
    profile: { ...archived.profile, name: '不可恢复员工' },
  };
  await page.route(
    (url) => url.pathname.startsWith('/api/v1/employee-instances'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/content')) return route.fulfill({ json: details });
      if (path.endsWith('/modules'))
        return route.fulfill({
          json: {
            modules: [
              {
                descriptor: brandMediaModule,
                binding: {
                  organizationId: id(3),
                  ownerId: id(5),
                  workspaceId: id(4),
                  instanceId: id(7),
                  release: brandMediaRelease,
                  revision: 1,
                  enabledAt: time,
                  revokedAt: null,
                },
                available: true,
                enabled: true,
              },
            ],
          },
        });
      if (path.endsWith('/employee-instances'))
        return route.fulfill({
          json: {
            instances: [archived, hidden],
            restorableInstances: [archived],
            nextBeforeId: null,
          },
        });
      return route.fulfill({ json: { instance } });
    },
  );
  await page.route('**/api/v1/d-entry/panels/*/team-task-plugin?*', (route) =>
    route.fulfill({
      json: { revision: 1, installed: true, enabledEmployeeIds: [id(7)] },
    }),
  );
}

async function preset(
  dialog: Locator,
  size: 'default' | 'confirm',
  width: number,
) {
  await dialog.waitFor();
  expect(await dialog.getAttribute('data-slot')).toBe(
    'workbench-dialog-content',
  );
  expect(await dialog.getAttribute('data-size')).toBe(size);
  expect(await dialog.getAttribute('aria-modal')).toBe('true');
  const box = await dialog.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const css = getComputedStyle(node);
    return {
      width: rect.width,
      x: rect.x,
      viewport: window.innerWidth,
      token: css.getPropertyValue('--ar-workbench-dialog-size').trim(),
      overflow: node.scrollWidth > node.clientWidth,
      title: getComputedStyle(node.querySelector('h2')!).fontSize,
    };
  });
  const standard = size === 'default' ? 560 : 528;
  const gutter = width < 600 ? 16 : 24;
  expect(box.token).toBe(`${standard}px`);
  expect(box.width).toBe(Math.min(standard, box.viewport - 2 * gutter));
  expect(box.x).toBeCloseTo((box.viewport - box.width) / 2, 0);
  expect(box.title).toBe('20px');
  expect(box.overflow).toBe(false);
}

async function keepDraftOnModifiedEscape(dialog: Locator, field: Locator) {
  await field.fill('正在编辑的员工名字');
  await field.press('Shift+Escape');
  expect(await dialog.isVisible()).toBe(true);
  await field.dispatchEvent('compositionstart');
  await field.press('Escape');
  expect(await dialog.isVisible()).toBe(true);
  expect(await field.inputValue()).toBe('正在编辑的员工名字');
  await field.dispatchEvent('compositionend');
  await field.dispatchEvent('keyup', { key: 'Escape' });
}

export function registerEmployeeManagementBrowserCases() {
  const suite =
    process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
      ? describe
      : describe.skip;
  suite('U3 employee management on the rc.2 AppFrame', () => {
    let host: Awaited<ReturnType<typeof startEmployeeProfile>>;
    let browser: Awaited<ReturnType<typeof chromium.launch>>;
    let evidence: string;

    beforeAll(async () => {
      const label = process.env.ALLRICE_RUN_U3_EVIDENCE;
      evidence = label
        ? resolve(
            process.env.HOME!,
            '..',
            'evidence',
            label,
            'employee-management',
          )
        : await createBrowserArtifacts();
      await mkdir(evidence, { recursive: true });
      host = await startEmployeeProfile();
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.ALLRICE_BROWSER_EXECUTABLE ??
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE,
      });
    }, 120_000);

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        await host?.close();
      }
    });

    it.each([
      [1440, 'light'],
      [1440, 'dark'],
      [390, 'light'],
      [390, 'dark'],
    ] as const)(
      'uses the employee dialog and confirmation presets at %i px (%s)',
      async (width, theme) => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          colorScheme: theme,
          reducedMotion: 'reduce',
        });
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        try {
          await routeDirectory(page);
          await page.goto(host.authUrl);
          const proceed = page.getByRole('button', {
            name: /^(继续|Continue)$/,
          });
          if (
            await proceed.waitFor({ timeout: 3000 }).then(
              () => true,
              () => false,
            )
          )
            await proceed.click();
          await page.waitForFunction(() => !!window.__u3EmployeeManagement);
          if (width === 1440 && theme === 'light')
            console.log(
              'U3 rc.2 React:',
              await page.evaluate(
                () => window.__u3EmployeeManagement!.reactVersion,
              ),
            );
          await page.evaluate((mode) => {
            const manager = window.__u3EmployeeManagement!;
            manager.theme(mode);
            manager.open();
          }, theme);
          await page.waitForFunction(
            (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
            theme === 'dark',
          );

          const open = (name: string) =>
            page.getByRole('button', { name, exact: true }).click();
          const dialog = (name: string) =>
            page.getByRole('dialog', { name, exact: true });
          const shot = (stage: string) =>
            page.screenshot({
              path: join(evidence, `${stage}-${width}-${theme}.png`),
              animations: 'disabled',
            });
          const escape = async (dialog: Locator) => {
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'detached' });
          };

          await open('创建员工');
          const create = dialog('创建 AI 员工');
          await preset(create, 'default', width);
          const name = create.getByRole('textbox', { name: '员工名字' });
          await expect
            .poll(() =>
              name.evaluate((node) => ({
                focused: node === document.activeElement,
                active: document.activeElement?.outerHTML.slice(0, 280),
              })),
            )
            .toMatchObject({ focused: true });
          expect(await create.getByRole('radio').count()).toBe(12);
          expect(
            await create
              .getByRole('heading', { name: '人设', exact: true })
              .count(),
          ).toBe(0);
          expect(
            await create
              .getByText('它是谁、怎么干活、怎么说话', { exact: true })
              .count(),
          ).toBe(0);
          expect(
            await create
              .getByRole('region', { name: '员工基本信息' })
              .locator('svg[data-employee-avatar]')
              .first()
              .evaluate((node) => {
                const avatar = node.getBoundingClientRect();
                const input = node
                  .parentElement!.querySelector('[data-employee-name]')!
                  .parentElement!.getBoundingClientRect();
                const field = node.nextElementSibling!.getBoundingClientRect();
                return {
                  width: avatar.width,
                  height: avatar.height,
                  inputHeight: input.height,
                  centerDelta:
                    avatar.top +
                    avatar.height / 2 -
                    field.top -
                    field.height / 2,
                };
              }),
          ).toEqual({
            width: 56,
            height: 56,
            inputHeight: 44,
            centerDelta: 0,
          });
          const colors = create.getByRole('group', { name: '头像颜色' });
          expect(
            await create.getByText('头像颜色', { exact: true }).count(),
          ).toBe(0);
          for (const color of ['暖石板', '梅紫'])
            await colors
              .getByRole('radio', { name: color, exact: true })
              .waitFor();
          const layout = await colors
            .locator('svg[data-employee-avatar]')
            .evaluateAll((nodes) => {
              const rows = new Map<number, number>();
              for (const node of nodes) {
                const y = node.getBoundingClientRect().y;
                rows.set(y, (rows.get(y) ?? 0) + 1);
              }
              return [...rows.values()];
            });
          expect(layout).toEqual([6, 6]);
          await colors
            .getByRole('radio', { name: '梅紫', exact: true })
            .check();
          expect(
            await create
              .getByRole('region', { name: '员工基本信息' })
              .locator('svg[data-employee-avatar]')
              .first()
              .getAttribute('data-employee-avatar'),
          ).toBe('plum');
          expect(await colors.locator('input:checked').count()).toBe(1);
          expect(
            await colors
              .locator('label:has(input:checked) svg[data-employee-avatar]')
              .evaluate((node) => {
                const ring = getComputedStyle(node.parentElement!);
                return (
                  ring.borderTopStyle === 'solid' &&
                  ring.borderTopColor !== 'rgba(0, 0, 0, 0)'
                );
              }),
          ).toBe(true);
          expect(
            await create.getByRole('button', { name: '确认创建' }).isDisabled(),
          ).toBe(true);
          await shot('create');
          await keepDraftOnModifiedEscape(create, name);
          await escape(create);
          await expect
            .poll(() =>
              page
                .getByRole('button', { name: '创建员工', exact: true })
                .evaluate((node) => node === document.activeElement),
            )
            .toBe(true);

          let memoryReads = 0;
          await page.route('**/api/v1/memories/**', (route) => {
            memoryReads++;
            const url = new URL(route.request().url());
            expect(url.pathname).toBe('/api/v1/memories/manage');
            expect(url.searchParams.get('instanceId')).toBe(id(7));
            expect(
              route.request().headers()['x-allrice-expected-session-id'],
            ).toBe(id(81));
            return route.fulfill({
              json: {
                schemaVersion: 2,
                workspaceId: id(4),
                instanceId: id(7),
                counts: { active: 0, pending: 0 },
                active: [],
                pending: [],
                collectionVersion: 'sha256:' + 'a'.repeat(64),
                pageVersion: 'sha256:' + 'b'.repeat(64),
                nextActiveCursor: null,
              },
            });
          });
          await open('员工详情');
          const details = dialog('Rice员工详情');
          await preset(details, 'default', width);
          await details
            .getByRole('heading', { name: 'AI 员工详情', exact: true })
            .waitFor();
          const persona = details.getByRole('region', { name: '基础与人设' });
          await persona.waitFor();
          expect(
            await persona.evaluate(
              (node) => getComputedStyle(node).borderTopWidth,
            ),
          ).toBe('0px');
          const memory = details.getByRole('button', {
            name: '员工记忆',
            exact: true,
          });
          expect(await memory.getAttribute('data-variant')).toBe('outline');
          expect(memoryReads).toBe(0);
          await memory.click();
          await page.getByText('还没有员工记忆', { exact: true }).waitFor();
          expect(memoryReads).toBe(1);
          await page
            .getByRole('button', { name: '返回员工详情', exact: true })
            .click();
          await expect
            .poll(() =>
              memory.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          const brand = details.getByRole('button', {
            name: '品牌自媒体',
            exact: true,
          });
          const team = details.getByRole('button', {
            name: '团队任务',
            exact: true,
          });
          await brand.waitFor();
          await team.waitFor();
          for (const entry of [brand, team]) {
            expect(await entry.getAttribute('data-variant')).toBe('outline');
            expect(await entry.locator('svg').count()).toBe(2);
            expect(
              await entry.evaluate(
                (node) => getComputedStyle(node, '::before').height,
              ),
            ).toBe('32px');
          }
          const a = (await brand.boundingBox())!;
          const b = (await team.boundingBox())!;
          expect(a.width).toBeCloseTo(b.width, 0);
          if (width === 1440) {
            expect(a.y).toBeCloseTo(b.y, 0);
            expect(b.x - (a.x + a.width)).toBeCloseTo(12, 0);
          } else {
            expect(a.x).toBeCloseTo(b.x, 0);
            expect(b.y - (a.y + a.height)).toBeCloseTo(12, 0);
          }
          await shot('details');
          const frame = await details.elementHandle();

          await team.click();
          const guide = dialog('团队任务');
          await preset(guide, 'default', width);
          expect(
            await guide.evaluate((node, original) => node === original, frame),
          ).toBe(true);
          await frame.dispose();
          expect(await page.getByRole('dialog').count()).toBe(1);
          const guideClose = guide.getByRole('button', {
            name: '关闭',
            exact: true,
          });
          expect(await guideClose.count()).toBe(1);
          const toggle = guide.getByRole('switch', { name: '团队任务' });
          expect(await toggle.getAttribute('aria-checked')).toBe('false');
          await toggle.click();
          expect(await toggle.getAttribute('aria-checked')).toBe('true');
          const thumb = toggle.locator('[data-slot="workbench-switch-thumb"]');
          expect(
            await thumb.evaluate((node) => getComputedStyle(node).borderWidth),
          ).toBe('0px');
          expect(
            await thumb.evaluate((node) => getComputedStyle(node).boxShadow),
          ).not.toBe('none');
          await shot('team-guide');
          await guide
            .getByRole('button', { name: '返回员工详情', exact: true })
            .click();
          await details.waitFor();
          await team.click();
          await guideClose.click();
          await guide.waitFor({ state: 'hidden' });
          expect(await details.isVisible()).toBe(false);
          await open('员工详情');
          await team.click();
          await guide.waitFor();
          await escape(guide);
          expect(await details.isVisible()).toBe(true);
          await expect
            .poll(() =>
              team.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);

          await team.click();
          await guide.waitFor();
          const closeTopModal = async (dialog: Locator) => {
            const stack = await page.evaluate(() =>
              [
                ...document.querySelectorAll(
                  '[role="dialog"][aria-modal="true"], [role="menu"]',
                ),
              ].map((node) => ({
                role: node.getAttribute('role'),
                title: node.querySelector('h2')?.textContent,
                hidden: node.getAttribute('aria-hidden'),
              })),
            );
            if (process.platform === 'darwin')
              await page.keyboard.press('Meta+Alt+w');
            else
              await page.evaluate(() =>
                window.__u3EmployeeManagement!.closeTopModal(),
              );
            await dialog
              .waitFor({ state: 'detached', timeout: 3000 })
              .catch((cause: unknown) => {
                throw Error(
                  'Native close did not dismiss the foreground dialog: ' +
                    JSON.stringify(stack),
                  { cause },
                );
              });
          };
          await closeTopModal(guide);
          await expect
            .poll(() =>
              team.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          await closeTopModal(details);
          await expect
            .poll(() =>
              page
                .getByRole('button', { name: '员工详情', exact: true })
                .evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          await open('员工详情');
          await details.waitFor();

          await details.getByRole('button', { name: '编辑员工' }).click();
          const edit = dialog('编辑人设');
          await preset(edit, 'default', width);
          const nameField = edit.getByRole('textbox', { name: '名字' });
          await expect
            .poll(() =>
              nameField.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          await shot('edit');
          await keepDraftOnModifiedEscape(edit, nameField);
          await edit.getByRole('button', { name: '取消' }).click();
          await details.getByRole('button', { name: '归档这个员工' }).click();
          const confirmation = dialog('归档“Rice”？');
          await preset(confirmation, 'confirm', width);
          await shot('archive-confirmation');
          await escape(confirmation);
          await escape(details);

          await open('已归档');
          const archived = dialog('已归档');
          await preset(archived, 'default', width);
          await archived
            .getByRole('heading', { name: '财务助手', exact: true })
            .waitFor();
          expect(await archived.getByText('不可恢复员工').count()).toBe(0);
          await shot('archived');
          const employees = archived.getByRole('tab', { name: '员工' });
          await employees.focus();
          await page.keyboard.press('ArrowLeft');
          await archived
            .getByRole('tab', { name: '对话', selected: true })
            .waitFor();
          await escape(archived);

          await open('重命名会话');
          const rename = dialog('重命名会话');
          await preset(rename, 'confirm', width);
          await shot('rename');
          const title = rename.getByRole('textbox', { name: '会话名称' });
          await title.fill('新会话名称');
          await title.press('Enter');
          await rename.waitFor({ state: 'detached' });
          expect(await page.getByLabel('写入回执').textContent()).toBe(
            '新会话名称',
          );

          await open('重置人设');
          const reset = dialog('重置人设');
          await preset(reset, 'confirm', width);
          await shot('reset');
          await escape(reset);
          expect(errors).toEqual([]);
        } catch (error) {
          await page.screenshot({
            path: join(evidence, `failure-${width}-${theme}.png`),
          });
          throw error;
        } finally {
          await page.close();
        }
      },
      90_000,
    );
  });
}
