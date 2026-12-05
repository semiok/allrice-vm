import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AddEmployeeModuleInputSchema,
  brandMediaModule,
  brandMediaRelease,
  EmployeeModuleBindingSchema,
  OfficialSkillViewSchema,
  OfficialSkillWriteSchema,
  PersonalSkillConfirmRequestSchema,
  SetEmployeeModuleEnabledInputSchema,
  type EmployeeModuleBinding,
  type PersonalSkillItem,
  type PersonalSkillPreviewResponse,
} from '@allrice/contracts';
import { chromium, type Locator, type Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  skillTestConfirmed,
  skillTestPreview,
} from '../../../apps/web/test/employee-skills-host-data';
import { createBrowserArtifacts } from './browser-artifacts';
import { startInstalledProfile } from './installed-profile';
import { routeManagedAccountEntry } from './managed-account-boot.fixture';

const uuid = (sequence: number) =>
  'd3020000-0000-4000-8000-' + String(sequence).padStart(12, '0');

function openCatalog(page: Page) {
  return page.getByRole('button', { name: '职业技能', exact: true }).click();
}

async function capture(
  page: Page,
  locator: Locator,
  out: string,
  name: string,
  options: { columns?: number; dialogWidth?: number } = {},
) {
  for (const width of [1440, 390]) {
    const height = width === 1440 ? 900 : 844;
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(
        (value) => window.__a6Observed!.setTheme(value),
        theme,
      );
      await page.waitForFunction(
        (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
        theme === 'dark',
      );
      await locator.waitFor();
      await page.mouse.move(0, 0);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      expect(
        await page
          .locator('section[aria-label="职业技能"]')
          .evaluate((element) => element.scrollWidth - element.clientWidth),
      ).toBeLessThanOrEqual(0);
      if (options.columns !== undefined) {
        const grid = locator.locator('[data-slot="workbench-capability-grid"]');
        expect(
          await grid.evaluate(
            (element) =>
              getComputedStyle(element).gridTemplateColumns.split(' ').length,
          ),
        ).toBe(width === 390 ? 1 : options.columns);
      }
      if (options.dialogWidth !== undefined) {
        const box = (await locator.boundingBox())!;
        expect(box.width).toBeCloseTo(
          width === 390 ? 358 : options.dialogWidth,
        );
        expect(box.x).toBeGreaterThanOrEqual(16);
        expect(box.x + box.width).toBeLessThanOrEqual(width - 16);
      }
      await page.screenshot({
        path: join(out, name + '-' + width + '-' + theme + '.png'),
        animations: 'disabled',
        caret: 'hide',
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

export function registerVocationalCatalogTests() {
  it(
    'renders the U1 directory and preserves the scoped writes and native draft',
    { timeout: 180_000 },
    async () => {
      const out = await createBrowserArtifacts();
      const host = await startInstalledProfile(
        new URL('./fixtures/account-workbench-client.js', import.meta.url),
        {
          expectedDshVersion: '0.2.1-rc.2',
          stockLayout: true,
          hostFixture: {
            source: new URL(
              './fixtures/authored-skill-browser-host.js',
              import.meta.url,
            ),
            patch: [
              {
                id: 'agent-default-model',
                config: {
                  provider: 'account-workbench-fixture',
                  model: 'authored-fixture',
                },
              },
            ],
          },
        },
      );
      try {
        const browser = await chromium.launch({
          headless: true,
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        try {
          const root = await vi.waitFor(
            async () =>
              z
                .object({
                  nativeSessionId: z.string(),
                  nativeWorkspaceId: z.string(),
                })
                .parse(
                  JSON.parse(
                    await readFile(
                      join(host.root, 'fixture-plugin/authored-skill.json'),
                      'utf8',
                    ),
                  ),
                ),
            {
              timeout: 15_000,
            },
          );
          const login = await browser.newPage();
          await login.goto(host.authUrl);
          const proceed = login.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          if (await proceed.isVisible()) await proceed.click();
          const page = await browser.newPage({
            storageState: await login.context().storageState(),
            viewport: { width: 1440, height: 900 },
            reducedMotion: 'reduce',
            deviceScaleFactor: 1,
          });
          await login.close();
          page.setDefaultTimeout(7000);
          const errors: string[] = [];
          page.on('pageerror', (error) =>
            errors.push(error.stack ?? error.message),
          );
          page.on('console', (event) => {
            if (
              event.type() === 'error' &&
              !event.text().startsWith('Failed to load resource:')
            )
              errors.push(event.text());
          });
          const target = {
            ...root,
            organizationId: uuid(1),
            personId: uuid(2),
            workspaceId: uuid(3),
            employeeInstanceId: uuid(4),
            threadId: uuid(5),
            vmId: uuid(6),
          };
          const peer = uuid(7);
          await page.addInitScript(
            ({ target, peer, loginSessionId }) => {
              window.__a6Sockets = [];
              const NativeSocket = window.WebSocket;
              window.WebSocket = class extends NativeSocket {
                constructor(url: string | URL, protocols?: string | string[]) {
                  super(url, protocols);
                  if (new URL(this.url).pathname === '/api/remote.mux')
                    window.__a6Sockets.push(this);
                }
              };
              const lifetime = new AbortController();
              const workspace = {
                viewerId: target.personId,
                organizationId: target.organizationId,
                workspaceId: target.workspaceId,
                canAdminister: false,
                employeeProfiles: [],
                sessionModels: [],
                employees: [
                  {
                    id: target.employeeInstanceId,
                    name: '小 A',
                    accentColor: 'blue',
                  },
                  { id: peer, name: '产品策划', accentColor: 'green' },
                ].map(({ id, name, accentColor }) => ({
                  id,
                  instanceId: id,
                  employeeId: id,
                  versions: [],
                  isDefault: id === target.employeeInstanceId,
                  currentVersion: {
                    id,
                    manifest: { name, appearance: { accentColor } },
                  },
                })),
                sessions: [
                  {
                    id: target.threadId,
                    title: '职业技能验收',
                    ownerId: target.personId,
                    employeeAssignmentId: target.employeeInstanceId,
                    employeeVersionId: target.employeeInstanceId,
                    visibility: 'private',
                    archivedAt: null,
                    updatedAt: '2026-12-01T15:00:00Z',
                  },
                ],
              };
              const directory = {
                workspace,
                roots: [{ target, signal: lifetime.signal }],
              } as NonNullable<
                ReturnType<Window['__a6Admission']['getDirectory']>
              >;
              window.__a6Admission = {
                principal: {
                  organizationId: target.organizationId,
                  personId: target.personId,
                  vmId: target.vmId,
                },
                loginSessionId,
                signal: lifetime.signal,
                initial: target,
                sidebar: { createEmployee() {}, openEmployeeSettings() {} },
                getDirectory: () => directory,
                subscribeDirectory: () => () => {},
                async openThread() {
                  throw Error('The fixture has one open native Session');
                },
              };
            },
            { target, peer, loginSessionId: uuid(8) },
          );

          const source = z
            .object({
              skills: z.array(
                OfficialSkillViewSchema.omit({
                  revision: true,
                  enabledEmployeeIds: true,
                  state: true,
                }).strip(),
              ),
            })
            .parse(
              JSON.parse(
                await readFile(
                  new URL(
                    '../../../skills/vocational/catalog.json',
                    import.meta.url,
                  ),
                  'utf8',
                ),
              ),
            );
          const official = source.skills.map((skill) =>
            OfficialSkillViewSchema.parse({
              ...skill,
              revision: 1,
              state:
                skill.tier === 'builtin'
                  ? 'builtin'
                  : skill.tier === 'preinstalled'
                    ? 'installed'
                    : 'uninstalled',
              enabledEmployeeIds:
                skill.tier === 'builtin'
                  ? [target.employeeInstanceId]
                  : skill.name === 'doc-coauthoring'
                    ? [target.employeeInstanceId, peer]
                    : [],
            }),
          );
          const grants = new Map<string, EmployeeModuleBinding>();
          grants.set(
            target.employeeInstanceId,
            EmployeeModuleBindingSchema.parse({
              organizationId: target.organizationId,
              ownerId: target.personId,
              workspaceId: target.workspaceId,
              instanceId: target.employeeInstanceId,
              release: brandMediaRelease,
              revision: 1,
              enabledAt: '2026-12-01T15:00:00Z',
              revokedAt: null,
            }),
          );
          let canManage = true;
          let teamEnabled = false;
          let teamReadable = true;
          let teamWrites = 0;
          let teamRevision = 1;
          const teamSaveStarted = Promise.withResolvers<void>();
          const teamSaveReply = Promise.withResolvers<void>();
          const writes: unknown[] = [];
          const workflowWrite = Promise.withResolvers<void>();
          const previewWrite = Promise.withResolvers<void>();
          let workflowBlocked = false;
          let previews = 0;
          let preview: PersonalSkillPreviewResponse | undefined;
          let confirmations = 0;
          const library: PersonalSkillItem[] = [];
          const repository = 'https://github.com/example/translation-review';
          await page.route('**/api/v1/me/native-task-queue?*', (route) =>
            route.fulfill({
              json: { tasks: [], activeLimit: 4, nextCursor: null },
            }),
          );
          await page.route(
            '**/api/v1/employee-instances/*/modules?*',
            (route) => {
              const instance = new URL(route.request().url()).pathname
                .split('/')
                .at(-2)!;
              const binding = grants.get(instance) ?? null;
              return route.fulfill({
                json: {
                  modules: [
                    {
                      descriptor: brandMediaModule,
                      binding,
                      available: true,
                      enabled: !!binding && !binding.revokedAt,
                    },
                  ],
                },
              });
            },
          );
          await page.route('**/api/v1/d-entry/panels/**', async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            const employee = {
              instanceId: target.employeeInstanceId,
              canInstall: canManage,
              personalSkills: [],
              platformSkills: [],
            };
            if (url.pathname.endsWith('/vocational-skills')) {
              if (request.method() === 'GET') {
                await route.fulfill({
                  json: { employee, library, official },
                });
                return;
              }
              const body = OfficialSkillWriteSchema.parse(
                request.postDataJSON(),
              );
              expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
                target.personId,
              );
              expect(url.searchParams.get('threadId')).toBe(target.threadId);
              const item = official.find(
                ({ id }) => id === body.installationId,
              )!;
              expect(body.expectedRevision).toBe(item.revision);
              writes.push(body);
              if (item.name === 'brand-topic' && body.operation === 'install') {
                workflowBlocked = true;
                await workflowWrite.promise;
              }
              item.revision++;
              item.state =
                body.operation === 'uninstall' ? 'uninstalled' : 'installed';
              if (body.operation === 'enable')
                item.enabledEmployeeIds.push(body.instanceId);
              if (body.operation === 'disable')
                item.enabledEmployeeIds = item.enabledEmployeeIds.filter(
                  (id) => id !== body.instanceId,
                );
              await route.fulfill({ json: { official: item } });
            } else if (url.pathname.endsWith('/skills')) {
              await route.fulfill({ json: employee });
            } else if (url.pathname.endsWith('/skills/preview')) {
              previews++;
              expect(request.postDataJSON()).toMatchObject({
                source: {
                  kind: 'github',
                  url: repository,
                },
              });
              if (previews === 1) {
                await previewWrite.promise;
                await route.fulfill({ status: 422, json: {} });
                return;
              }
              preview = skillTestPreview({
                instanceId: target.employeeInstanceId,
                workspaceId: target.workspaceId,
                operation: 'install',
                source: { kind: 'github', url: repository },
              });
              await route.fulfill({ json: preview });
            } else if (url.pathname.endsWith('/skills/confirm')) {
              const input = PersonalSkillConfirmRequestSchema.parse(
                request.postDataJSON(),
              );
              if (!preview) throw Error('Confirmation without a preview');
              expect(input.previewId).toBe(preview.previewId);
              expect(input.workspaceId).toBe(target.workspaceId);
              expect(url.searchParams.get('threadId')).toBe(target.threadId);
              const result = skillTestConfirmed(preview, input.requestId);
              const skill = {
                ...result.skill,
                bindings: [],
              };
              library.push(skill);
              confirmations++;
              await route.fulfill({
                json: {
                  skill,
                  receipt: { ...result.receipt, accountOnly: true },
                },
              });
            } else if (url.pathname.endsWith('/scene-skills')) {
              await route.fulfill({
                json: {
                  instanceId: target.employeeInstanceId,
                  source: 'personal',
                  skills: [],
                },
              });
            } else if (url.pathname.endsWith('/team-task-plugin')) {
              if (request.method() === 'POST') {
                teamWrites++;
                expect(request.postDataJSON()).toEqual({
                  operation: 'configure',
                  revision: 1,
                  employeeChanges: [{ employeeId: peer, enabled: true }],
                });
                teamRevision = 2;
                teamSaveStarted.resolve();
                await teamSaveReply.promise;
                await route.fulfill({
                  json: {
                    revision: 2,
                    installed: true,
                    enabledEmployeeIds: [target.employeeInstanceId, peer],
                  },
                });
                return;
              }
              if (!teamReadable) {
                await route.fulfill({ status: 403, json: {} });
                return;
              }
              await route.fulfill({
                json: teamEnabled
                  ? {
                      revision: teamRevision,
                      installed: true,
                      enabledEmployeeIds:
                        teamRevision === 1
                          ? [target.employeeInstanceId]
                          : [target.employeeInstanceId, peer],
                    }
                  : { revision: 0, installed: false, enabledEmployeeIds: [] },
              });
            } else if (url.pathname.endsWith('/subagent-plugin')) {
              await route.fulfill({
                json: {
                  revision: 1,
                  installed: true,
                  enabledEmployeeIds: [peer],
                },
              });
            } else if (
              url.pathname.endsWith('/modules') &&
              request.method() === 'POST'
            ) {
              const add = AddEmployeeModuleInputSchema.safeParse(
                request.postDataJSON(),
              );
              if (add.success) {
                expect(url.pathname).toBe(
                  `/api/v1/d-entry/panels/${peer}/modules`,
                );
                expect(url.searchParams.get('threadId')).toBeNull();
                expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
                  target.personId,
                );
                expect(add.data.instanceId).toBe(peer);
                expect(add.data.workspaceId).toBe(target.workspaceId);
                expect(add.data.release).toEqual(brandMediaRelease);
                expect(grants.has(peer)).toBe(false);
                const binding = EmployeeModuleBindingSchema.parse({
                  organizationId: target.organizationId,
                  ownerId: target.personId,
                  workspaceId: add.data.workspaceId,
                  instanceId: add.data.instanceId,
                  release: add.data.release,
                  revision: 1,
                  enabledAt: '2026-12-01T16:00:00Z',
                  revokedAt: null,
                });
                grants.set(peer, binding);
                await route.fulfill({ json: { binding, replayed: false } });
                return;
              }
              const body = SetEmployeeModuleEnabledInputSchema.parse(
                request.postDataJSON(),
              );
              const binding = grants.get(body.instanceId)!;
              expect(url.searchParams.get('threadId')).toBe(target.threadId);
              expect(body.expectedRevision).toBe(binding.revision);
              expect(body.release).toEqual(brandMediaRelease);
              writes.push(body);
              const changed = {
                ...binding,
                revision: binding.revision + 1,
                revokedAt: body.enabled ? null : '2026-12-01T16:00:00Z',
              };
              grants.set(body.instanceId, changed);
              await route.fulfill({
                json: { binding: changed, replayed: false },
              });
            } else {
              await route.fulfill({ status: 404, json: {} });
            }
          });
          await routeManagedAccountEntry(page, host.origin);
          await page.goto(host.origin);
          await page.waitForFunction(() => !!window.__a6Observed);
          expect(
            await page.evaluate(
              async () => (await window.__a6Runtime.started).state,
            ),
          ).toBe('ready');
          const readSession = () =>
            page.evaluate(() => {
              const observed = window.__a6Observed!;
              const { account, active } = observed.inspect();
              return { account, active, generation: observed.generation() };
            });
          const draft = page.locator(
            '[data-composer-input][contenteditable="true"]',
          );
          await draft.fill('请保留这段原输入。');
          const originalSession = await vi.waitFor(async () => {
            const session = await readSession();
            expect(session.account).toBe(target.threadId);
            expect(session.active).toBe(root.nativeSessionId);
            expect(session.generation).not.toBeNull();
            return session;
          });
          let promptRequests = 0;
          page.on('request', (request) => {
            if (
              new URL(request.url()).pathname === '/api/session/prompt' &&
              request.method() === 'POST'
            )
              promptRequests++;
          });

          await openCatalog(page);
          const shelf = page.getByRole('region', {
            name: '职业技能',
            exact: true,
          });
          const tabs = shelf.getByRole('tablist', { name: '职业技能类型' });
          const filters = shelf.getByRole('tablist', { name: '通用技能筛选' });
          const select = (name: RegExp) =>
            tabs.getByRole('tab', { name }).click();
          const card = (name: string) =>
            shelf.getByRole('article', { name, exact: true });
          const detail = (name: string) =>
            card(name).getByRole('button', {
              name: '查看' + name + '详情',
              exact: true,
            });
          const dialog = (name: string) =>
            page.getByRole('dialog', { name, exact: true });

          try {
            await card('Office 文档处理')
              .getByText('内置', { exact: true })
              .waitFor();
          } catch (error) {
            await writeFile(
              join(out, 'failed-open.json'),
              JSON.stringify(
                {
                  text: await page.locator('body').innerText(),
                  errors,
                },
                null,
                2,
              ),
            );
            await page.screenshot({ path: join(out, 'failed-open.png') });
            console.info('U2 vocational catalog failed-open artifacts:', out);
            throw error;
          }
          expect(
            await card('Office 文档处理')
              .getByRole('button', { name: '安装', exact: true })
              .count(),
          ).toBe(0);
          await tabs
            .getByRole('tab', { name: /^通用技能 / })
            .press('ArrowRight');
          expect(
            await tabs
              .getByRole('tab', { name: /^工作流程 / })
              .getAttribute('aria-selected'),
          ).toBe('true');
          await select(/^通用技能 /);
          await filters
            .getByRole('tab', { name: /^全部 / })
            .press('ArrowRight');
          const installedFilter = filters.getByRole('tab', {
            name: /^已安装 /,
          });
          expect(await installedFilter.getAttribute('aria-selected')).toBe(
            'true',
          );
          expect(await card('前端设计').count()).toBe(0);
          await installedFilter.press('Home');
          await card('前端设计').waitFor();
          await capture(page, shelf, out, 'skills', { columns: 3 });
          const outline = card('前端设计').getByRole('button', {
            name: '安装',
            exact: true,
          });
          const installed = card('文档共创').getByRole('button', {
            name: '已安装',
            exact: true,
          });
          const add = shelf.getByRole('button', {
            name: '添加技能',
            exact: true,
          });
          for (const [control, visualHeight] of [
            [outline, '32px'],
            [installed, '32px'],
            [add, '36px'],
          ] as const)
            expect(
              await control.evaluate(
                (node) => getComputedStyle(node, '::before').height,
              ),
            ).toBe(visualHeight);

          await detail('Office 文档处理').click();
          const skills = dialog('Office 文档处理');
          await capture(page, skills, out, 'skill-detail', {
            dialogWidth: 560,
          });
          expect(
            await skills
              .getByRole('button', { name: '卸载', exact: true })
              .count(),
          ).toBe(0);
          await page.keyboard.press('Escape');
          await skills.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              detail('Office 文档处理').evaluate(
                (node) => document.activeElement === node,
              ),
            )
            .toBe(true);

          await add.click();
          const sourceDialog = dialog('添加技能');
          expect(await sourceDialog.getAttribute('aria-modal')).toBe('true');
          const repo = sourceDialog.getByLabel('GitHub 仓库地址');
          await expect
            .poll(() =>
              repo.evaluate((node) => document.activeElement === node),
            )
            .toBe(true);
          const sidebarCollapsed = () =>
            page.locator('[data-sidebar-collapsed]').count();
          if (process.platform === 'darwin') {
            const before = await sidebarCollapsed();
            await repo.press('Meta+Alt+KeyB');
            expect(await sidebarCollapsed()).toBe(before);
          }
          await capture(page, sourceDialog, out, 'add-skill', {
            dialogWidth: 528,
          });
          const zipTab = sourceDialog.getByRole('tab', {
            name: '上传技能包',
            exact: true,
          });
          await zipTab.click();
          await zipTab.press('ArrowRight');
          expect(
            await sourceDialog
              .getByRole('tab', { name: '让员工创建', exact: true })
              .getAttribute('aria-selected'),
          ).toBe('true');
          await sourceDialog
            .getByRole('tab', { name: 'GitHub 导入', exact: true })
            .click();
          await repo.fill(repository);
          await repo.press('Shift+Escape');
          expect(await repo.inputValue()).toBe(repository);
          await repo.dispatchEvent('compositionstart');
          await repo.dispatchEvent('compositionend');
          await repo.press('Escape');
          expect(await repo.inputValue()).toBe(repository);
          try {
            await sourceDialog
              .getByRole('button', { name: '读取仓库', exact: true })
              .click();
            await sourceDialog
              .getByText('正在读取…', { exact: true })
              .waitFor();
            await expect.poll(() => previews).toBe(1);
            expect(
              await sourceDialog.evaluate((node) =>
                node.contains(document.activeElement),
              ),
            ).toBe(true);
          } finally {
            previewWrite.resolve();
          }
          await sourceDialog
            .getByRole('alert')
            .getByText(
              '无法读取这个技能包，请检查根目录的 SKILL.md 和文件限制。',
            )
            .waitFor();
          await page.keyboard.press('Escape');
          await sourceDialog.waitFor({ state: 'hidden' });
          if (process.platform === 'darwin') {
            const before = await sidebarCollapsed();
            await page.keyboard.press('Meta+Alt+KeyB');
            await expect.poll(sidebarCollapsed).not.toBe(before);
            await page.keyboard.press('Meta+Alt+KeyB');
            await expect.poll(sidebarCollapsed).toBe(before);
          }
          await expect
            .poll(() => add.evaluate((node) => document.activeElement === node))
            .toBe(true);

          await add.click();
          await repo.fill(repository);
          await sourceDialog
            .getByRole('button', { name: '读取仓库', exact: true })
            .click();
          const confirmation = dialog('确认添加');
          await confirmation.getByText('翻译校对', { exact: true }).waitFor();
          expect(await confirmation.getAttribute('aria-modal')).toBe('true');
          await confirmation.press('Shift+Escape');
          expect(await confirmation.isVisible()).toBe(true);
          await page.keyboard.down('Escape');
          try {
            await sourceDialog.waitFor();
            await page.keyboard.down('Escape');
            expect(await repo.inputValue()).toBe(repository);
          } finally {
            await page.keyboard.up('Escape');
          }
          await sourceDialog
            .getByRole('button', { name: '读取仓库', exact: true })
            .click();
          await confirmation.getByText('翻译校对', { exact: true }).waitFor();
          expect(confirmations).toBe(0);
          await confirmation
            .getByRole('button', { name: '确认添加', exact: true })
            .click();
          const installedImport = dialog('添加完成');
          await installedImport
            .getByText('已添加“翻译校对”', { exact: true })
            .waitFor();
          await installedImport
            .getByRole('button', { name: '完成', exact: true })
            .click();
          await filters
            .getByRole('tab', { name: '我的添加 1', exact: true })
            .click();
          await card('translation-review')
            .getByText(/GitHub 导入/)
            .waitFor();
          await filters.getByRole('tab', { name: /^全部 / }).click();

          await outline.click();
          await card('前端设计')
            .getByRole('button', { name: '已安装', exact: true })
            .waitFor();
          await select(/^工作流程 /);
          await card('品牌选题').waitFor();
          await capture(page, shelf, out, 'workflows', { columns: 3 });
          await detail('品牌选题').click();
          const flow = dialog('品牌选题');
          await capture(page, flow, out, 'workflow-detail', {
            dialogWidth: 640,
          });
          await flow
            .getByRole('button', { name: '安装…', exact: true })
            .click();
          const installFlow = dialog('安装品牌选题');
          await expect
            .poll(async () => (await installFlow.boundingBox())?.width)
            .toBe(528);
          try {
            await installFlow
              .getByRole('button', { name: '仅安装', exact: true })
              .click();
            await expect.poll(() => workflowBlocked).toBe(true);
            await page.keyboard.press('Escape');
            expect(await installFlow.isVisible()).toBe(true);
            expect(
              await installFlow
                .getByRole('button', { name: '关闭', exact: true })
                .isDisabled(),
            ).toBe(true);
          } finally {
            workflowWrite.resolve();
          }
          await flow
            .getByRole('button', { name: '启用到员工…', exact: true })
            .waitFor();
          await flow.getByRole('button', { name: '卸载', exact: true }).click();
          const uninstall = dialog('卸载“品牌选题”？');
          await expect
            .poll(async () => (await uninstall.boundingBox())?.width)
            .toBe(528);
          await uninstall
            .getByRole('button', { name: '取消', exact: true })
            .click();
          await flow.waitFor();
          await page.keyboard.press('Escape');
          await flow.waitFor({ state: 'hidden' });

          await select(/^应用插件 /);
          const media = card('品牌自媒体');
          await media
            .getByRole('button', { name: '打开', exact: true })
            .waitFor();
          await capture(page, shelf, out, 'plugins', { columns: 3 });
          await detail('品牌自媒体').click();
          const plugin = dialog('品牌自媒体');
          await capture(page, plugin, out, 'plugin-detail', {
            dialogWidth: 560,
          });
          const brandToggle = plugin.getByRole('switch', {
            name: '为当前员工启用 品牌自媒体',
            exact: true,
          });
          await brandToggle.click();
          await plugin
            .getByRole('button', { name: '为当前员工启用', exact: true })
            .waitFor();
          expect(
            await plugin
              .getByRole('button', { name: '打开', exact: true })
              .count(),
          ).toBe(0);
          expect(
            grants.get(target.employeeInstanceId)?.revokedAt,
          ).not.toBeNull();
          await page.keyboard.press('Escape');
          await plugin.waitFor({ state: 'hidden' });
          await media
            .getByRole('button', { name: '为当前员工启用', exact: true })
            .waitFor();
          await media.getByText('未启用', { exact: true }).waitFor();
          expect(
            await media
              .getByRole('button', { name: '打开', exact: true })
              .count(),
          ).toBe(0);
          const configure = dialog('启用到员工');
          const child = card('子智能体');
          await child.getByText('未启用', { exact: true }).waitFor();
          await child
            .getByRole('button', { name: '已安装', exact: true })
            .click();
          await configure.waitFor();
          await configure
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await configure.waitFor({ state: 'hidden' });
          teamEnabled = true;
          await select(/^通用技能 /);
          await select(/^应用插件 /);
          const team = card('团队任务');
          const teamShell = team.locator('..');
          await team
            .getByRole('button', { name: '打开', exact: true })
            .waitFor();
          await team
            .getByRole('button', { name: '启用到员工…', exact: true })
            .click();
          await configure.waitFor();
          const peerChoice = configure.getByRole('switch', {
            name: '产品策划',
            exact: true,
          });
          expect(await peerChoice.getAttribute('aria-checked')).toBe('false');
          await peerChoice.click();
          await page.keyboard.press('Shift+Escape');
          expect(await peerChoice.getAttribute('aria-checked')).toBe('true');
          expect(teamWrites).toBe(0);
          await configure
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await configure.waitFor({ state: 'hidden' });

          const invalidateTeam = () =>
            page.evaluate((scope) => {
              window.dispatchEvent(
                new CustomEvent(
                  `allrice.team-task-plugin:${scope.organizationId}:${scope.personId}`,
                ),
              );
            }, target);
          await team
            .getByRole('button', { name: '启用到员工…', exact: true })
            .click();
          await configure.waitFor();
          teamReadable = false;
          await invalidateTeam();
          await configure.waitFor({ state: 'hidden' });
          await teamShell
            .getByText('暂时无法读取团队任务状态。', { exact: true })
            .waitFor();
          expect(
            await team.getByRole('button', { name: /打开|启用到员工/ }).count(),
          ).toBe(0);
          expect(teamWrites).toBe(0);
          teamReadable = true;
          await teamShell
            .getByRole('button', { name: '重试', exact: true })
            .click();
          await team
            .getByRole('button', { name: '打开', exact: true })
            .waitFor();

          const teamNotifications: unknown[] = [];
          await page.exposeFunction('observeLateTeamSave', (detail: unknown) =>
            teamNotifications.push(detail),
          );
          await page.evaluate((scope) => {
            const channel = new BroadcastChannel(
              `allrice.team-task-plugin:${scope.organizationId}:${scope.personId}`,
            );
            channel.addEventListener(
              'message',
              (event) =>
                void (
                  window as typeof window & {
                    observeLateTeamSave(detail: unknown): Promise<number>;
                  }
                ).observeLateTeamSave(event.data),
              { once: true },
            );
            window.addEventListener('pagehide', () => channel.close(), {
              once: true,
            });
          }, target);
          await team
            .getByRole('button', { name: '启用到员工…', exact: true })
            .click();
          await peerChoice.click();
          try {
            await configure
              .getByRole('button', { name: '保存', exact: true })
              .click();
            await teamSaveStarted.promise;
            teamReadable = false;
            await invalidateTeam();
            await configure.waitFor({ state: 'hidden' });
          } finally {
            teamSaveReply.resolve();
          }
          await expect
            .poll(() => teamNotifications)
            .toEqual([{ workspaceId: target.workspaceId, employees: [peer] }]);
          expect(
            await team.getByRole('button', { name: /打开|启用到员工/ }).count(),
          ).toBe(0);
          expect(teamWrites).toBe(1);
          teamReadable = true;
          await teamShell
            .getByRole('button', { name: '重试', exact: true })
            .click();
          await team
            .getByRole('button', { name: '打开', exact: true })
            .waitFor();

          await select(/^员工启停 /);
          const peerDisclosure = shelf.getByRole('button', {
            name: '产品策划',
            exact: true,
          });
          await peerDisclosure.click();
          const a = shelf.getByRole('switch', {
            name: '小 A · 文档共创',
            exact: true,
          });
          const b = shelf.getByRole('switch', {
            name: '产品策划 · 文档共创',
            exact: true,
          });
          await a.waitFor();
          await b.waitFor();
          expect(await a.getAttribute('aria-checked')).toBe('true');
          expect(await b.getAttribute('aria-checked')).toBe('true');
          const thumb = a.locator('[data-slot="workbench-switch-thumb"]');
          expect(
            await thumb.evaluate((node) => getComputedStyle(node).borderWidth),
          ).toBe('0px');
          expect(
            await thumb.evaluate((node) => getComputedStyle(node).boxShadow),
          ).not.toBe('none');
          await capture(page, shelf, out, 'employee-controls', { columns: 2 });
          await a.click();
          await expect.poll(() => a.getAttribute('aria-checked')).toBe('false');
          expect(await b.getAttribute('aria-checked')).toBe('true');
          const brandInstall = shelf.getByRole('button', {
            name: '为产品策划安装并启用品牌自媒体',
            exact: true,
          });
          const peerBrand = shelf.getByRole('switch', {
            name: '产品策划 · 品牌自媒体',
            exact: true,
          });
          await brandInstall.waitFor();
          expect(await peerBrand.count()).toBe(0);
          expect(grants.has(peer)).toBe(false);
          const previouslyRevoked = grants.get(target.employeeInstanceId);
          expect(previouslyRevoked?.revokedAt).toBe('2026-12-01T16:00:00Z');
          await brandInstall.click();
          await expect
            .poll(() => peerBrand.getAttribute('aria-checked'))
            .toBe('true');
          expect(grants.get(peer)).toMatchObject({
            revision: 1,
            revokedAt: null,
          });
          expect(grants.get(target.employeeInstanceId)).toEqual(
            previouslyRevoked,
          );

          await select(/^通用技能 /);
          await page.setViewportSize({ width: 390, height: 844 });
          await add.click();
          await sourceDialog
            .getByRole('tab', { name: '让员工创建', exact: true })
            .click();
          await sourceDialog
            .getByRole('button', { name: '去创建', exact: true })
            .click();
          await shelf
            .getByText('当前对话有草稿或正在提交，原输入已保留。', {
              exact: true,
            })
            .waitFor();
          await add.click();
          await repo.fill(repository);
          canManage = false;
          await sourceDialog
            .getByRole('button', { name: '读取仓库', exact: true })
            .click();
          await sourceDialog.waitFor({ state: 'hidden' });
          expect(previews).toBe(3);
          await expect
            .poll(() =>
              page.evaluate(() => ({
                tag: document.activeElement?.tagName,
                text: document.activeElement?.firstChild?.textContent?.slice(
                  0,
                  40,
                ),
              })),
            )
            .toEqual({ tag: 'H1', text: '职业技能' });
          await page.setViewportSize({ width: 1440, height: 900 });
          await shelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();
          await draft.waitFor();
          expect(await draft.innerText()).toBe('请保留这段原输入。');
          expect(await readSession()).toEqual(originalSession);
          await openCatalog(page);
          await card('前端设计').getByText('已安装', { exact: true }).waitFor();
          expect(await add.count()).toBe(0);
          expect(
            await card('前端设计')
              .getByRole('button', { name: '安装', exact: true })
              .count(),
          ).toBe(0);
          await detail('前端设计').click();
          await dialog('前端设计').waitFor();
          expect(
            await dialog('前端设计')
              .getByRole('button', { name: '卸载', exact: true })
              .count(),
          ).toBe(0);
          expect(writes).toHaveLength(4);
          expect(promptRequests).toBe(0);
          expect(errors).toEqual([]);
          await writeFile(
            join(out, 'identity.json'),
            JSON.stringify(
              {
                head: execFileSync('git', ['rev-parse', 'HEAD'], {
                  encoding: 'utf8',
                }).trim(),
                browser: browser.version(),
                nativeVersion: '0.2.1-rc.2',
                dpr: 1,
                productSha256: createHash('sha256')
                  .update(
                    await readFile(
                      new URL('../dist/client.js', import.meta.url),
                    ),
                  )
                  .digest('hex'),
                writes,
                confirmations,
                promptRequests,
                errors,
              },
              null,
              2,
            ) + '\n',
          );
          console.info('U2 vocational catalog artifacts:', out);
        } finally {
          await browser.close();
        }
      } finally {
        await host.close();
      }
    },
  );
}
