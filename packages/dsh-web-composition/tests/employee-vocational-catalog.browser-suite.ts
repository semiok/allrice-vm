import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import {
  AddEmployeeModuleInputSchema,
  brandMediaModule,
  brandMediaRelease,
  EmployeeModuleBindingSchema,
  materialsSciencePackRelease,
  type MeIndustryPacksResponse,
  OfficialSkillViewSchema,
  OfficialSkillWriteSchema,
  PersonalSkillConfirmRequestSchema,
  SetEmployeeModuleEnabledInputSchema,
  VocationalSkillManageRequestSchema,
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
import {
  exerciseVocationalMcp,
  installVocationalMcpFixture,
} from './fixtures/vocational-mcp-browser';

const uuid = (sequence: number) =>
  'd3020000-0000-4000-8000-' + String(sequence).padStart(12, '0');

function openCatalog(page: Page) {
  return page.getByRole('button', { name: '职业技能', exact: true }).click();
}

async function awaitBrowserGate(gate: Promise<void>, operation: string) {
  const deadline = AbortSignal.timeout(7_000);
  await Promise.race([
    gate,
    new Promise<never>((_resolve, reject) => {
      deadline.addEventListener(
        'abort',
        () => reject(Error('Browser did not reach ' + operation)),
        { once: true },
      );
    }),
  ]);
}

async function expectPickerAlignment(surface: Locator) {
  const rows = surface
    .getByRole('region', { name: '按员工启用', exact: true })
    .getByRole('listitem');
  for (const { actual, expected } of await rows.evaluateAll((cells) =>
    cells.map((cell) => {
      const control = cell.querySelector('[data-slot="workbench-switch"]')!;
      const row = cell.getBoundingClientRect();
      const toggle = control.getBoundingClientRect();
      const style = getComputedStyle(cell);
      return {
        actual:
          style.direction === 'rtl'
            ? toggle.left - row.left
            : row.right - toggle.right,
        expected:
          parseFloat(style.paddingInlineEnd) +
          parseFloat(style.borderInlineEndWidth),
      };
    }),
  ))
    expect(actual).toBeCloseTo(expected, 0);
}

async function capture(
  page: Page,
  locator: Locator,
  out: string,
  name: string,
  options: {
    columns?: number;
    gridSelector?: string;
    dialogWidth?: number;
    hoverInstalled?: Locator;
    verify?(): Promise<void>;
  } = {},
) {
  for (const width of [1440, 1280, 390]) {
    const height = width === 390 ? 844 : 900;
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
      if (options.hoverInstalled) {
        const card = options.hoverInstalled;
        await card.hover({ position: { x: 12, y: 16 } });
        const button = card.getByRole('button', {
          name: '已安装',
          exact: true,
        });
        await expect
          .poll(() =>
            button.evaluate((node) => {
              const style = getComputedStyle(node, '::before');
              return (
                style.borderBottomWidth === '1px' &&
                style.backgroundColor !==
                  getComputedStyle(node.closest('article')!).backgroundColor
              );
            }),
          )
          .toBe(true);
      }
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      const vocational = page.locator('section[aria-label="职业技能"]');
      if (await vocational.count())
        expect(
          await vocational.evaluate(
            (element) => element.scrollWidth - element.clientWidth,
          ),
        ).toBeLessThanOrEqual(0);
      if (options.columns !== undefined) {
        const columns =
          width === 390 ? 1 : width === 1280 ? 2 : options.columns;
        const grid = locator.locator(
          options.gridSelector ?? '[data-slot="workbench-capability-grid"]',
        );
        const count = await grid.count();
        expect(count).toBeGreaterThan(0);
        expect(
          await grid.evaluateAll((elements) =>
            elements.map(
              (element) =>
                getComputedStyle(element).gridTemplateColumns.split(' ').length,
            ),
          ),
        ).toEqual(Array(count).fill(columns));
      }
      if (options.dialogWidth !== undefined) {
        const box = (await locator.boundingBox())!;
        expect(box.width).toBeCloseTo(
          width === 390 ? 358 : options.dialogWidth,
        );
        expect(box.x).toBeGreaterThanOrEqual(16);
        expect(box.x + box.width).toBeLessThanOrEqual(width - 16);
      }
      await expectPickerAlignment(locator);
      await options.verify?.();
      await page.screenshot({
        path: join(out, name + '-' + width + '-' + theme + '.png'),
        animations: 'disabled',
        caret: 'hide',
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

function vocationalArtifacts() {
  const key = process.env.ALLRICE_RUN_VOCATIONAL_EVIDENCE;
  return createBrowserArtifacts(
    key && join(process.env.HOME!, '..', 'evidence', key),
  );
}

export function registerVocationalCatalogTests() {
  it(
    'opens real industry package views and applies one atomic selection per click',
    { timeout: 60_000 },
    async () => {
      const out = await vocationalArtifacts();
      const output = await build({
        entryPoints: [
          fileURLToPath(
            new URL(
              './fixtures/employee-vocational-industry-client.tsx',
              import.meta.url,
            ),
          ),
        ],
        outdir: out,
        bundle: true,
        write: false,
        jsx: 'automatic',
        format: 'iife',
        platform: 'browser',
        loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
      });
      const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      });
      try {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        await page.setContent(
          '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
        );
        for (const name of [
          'design-platform',
          'base',
          'ui-radius-tokens',
          'ui-focus-tokens',
          'ui-surface-tokens',
          'ui-content-tokens',
        ]) {
          await page.addStyleTag({
            content: await readFile(
              new URL(
                `../../../apps/web/app/dsh-upstream/${name}.css`,
                import.meta.url,
              ),
              'utf8',
            ),
          });
        }
        await page.addStyleTag({
          content: await readFile(
            new URL('../../ui/src/tokens.css', import.meta.url),
            'utf8',
          ),
        });
        await page.addStyleTag({
          content: output.outputFiles.find(({ path }) => path.endsWith('.css'))!
            .text,
        });
        await page.addStyleTag({
          content:
            'body{margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
        });
        await page.addScriptTag({
          content: output.outputFiles.find(({ path }) => path.endsWith('.js'))!
            .text,
        });
        const sidebar = page.getByRole('tablist', { name: '行业能力包' });
        const first = sidebar.getByRole('tab', { name: '验收行业包一 5' });
        const second = sidebar.getByRole('tab', { name: '验收行业包二 0' });
        const summary = page.getByRole('region', { name: '验收行业包一' });
        const picker = summary.getByRole('region', { name: '按员工启用' });
        const expand = (pack: Locator) =>
          pack.getByRole('button', { name: /^按员工启用 / });
        const all = picker.getByRole('checkbox', { name: '全选', exact: true });
        const records = page.locator('[aria-label="夹具写入"]');
        await first.waitFor();
        expect(await expand(summary).getAttribute('aria-expanded')).toBe(
          'false',
        );
        expect(await all.isVisible()).toBe(false);
        await expand(summary).click();
        expect(
          await summary.getByText('配套环境', { exact: true }).count(),
        ).toBe(1);
        expect(
          await all.evaluate((input: HTMLInputElement) => input.indeterminate),
        ).toBe(true);
        expect(
          await page.locator('[aria-label="目录分流"]').textContent(),
        ).toBe('ordinary');
        await all.press('Space');
        await expect
          .poll(() => records.textContent())
          .toBe(
            JSON.stringify([{ id: 'first', ids: ['reviewer'], enabled: true }]),
          );
        expect(await all.isChecked()).toBe(true);
        expect(
          await all.evaluate((input: HTMLInputElement) => input.indeterminate),
        ).toBe(false);
        await first.press('ArrowDown');
        expect(await second.getAttribute('aria-selected')).toBe('true');
        const secondPack = page.getByRole('region', { name: '验收行业包二' });
        await expand(secondPack).click();
        expect(
          await page
            .getByRole('switch', { name: '策划员工' })
            .getAttribute('aria-checked'),
        ).toBe('false');
        await second.press('ArrowUp');
        expect(await expand(summary).getAttribute('aria-expanded')).toBe(
          'false',
        );
        await expand(summary).click();
        expect(await all.isChecked()).toBe(true);
        await all.click();
        await expect.poll(() => all.isChecked()).toBe(false);
        expect(
          await all.evaluate((input: HTMLInputElement) => input.indeterminate),
        ).toBe(false);
        expect(JSON.parse((await records.textContent()) ?? '[]')).toEqual([
          { id: 'first', ids: ['reviewer'], enabled: true },
          { id: 'first', ids: ['planner', 'reviewer'], enabled: false },
        ]);
        const grid = page
          .getByRole('region', { name: '通用技能', exact: true })
          .locator('[data-slot="workbench-capability-grid"]');
        for (const width of [1440, 1280, 960, 390]) {
          await page.setViewportSize({ width, height: 900 });
          for (const dark of [false, true]) {
            await page.evaluate(
              (value) =>
                document.body.toggleAttribute('data-ds-dark-theme', value),
              dark,
            );
            expect(
              await grid.evaluate(
                (node) =>
                  getComputedStyle(node).gridTemplateColumns.split(' ').length,
              ),
            ).toBe(width >= 1280 ? 3 : width === 960 ? 2 : 1);
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth),
            ).toBe(width);
            const header = (await expand(summary).boundingBox())!;
            const checkbox = (await all.boundingBox())!;
            const checkboxText = (await picker
              .getByText('全选', { exact: true })
              .boundingBox())!;
            const rows = picker.getByRole('listitem');
            const firstRow = (await rows.first().boundingBox())!;
            expect(checkbox.x).toBeGreaterThan(header.x + header.width / 2);
            expect(checkboxText.x + checkboxText.width).toBeCloseTo(
              header.x + header.width,
              0,
            );
            expect(checkbox.y).toBeGreaterThanOrEqual(header.y + header.height);
            expect(checkbox.y + checkbox.height).toBeLessThan(firstRow.y);
            await expectPickerAlignment(summary);
            expect(
              await rows.evaluateAll((nodes) =>
                nodes.map((node) => node.getBoundingClientRect().height),
              ),
            ).toEqual([36, 36]);
            if (width !== 960)
              await page.screenshot({
                path: join(
                  out,
                  `industry-${width}-${dark ? 'dark' : 'light'}.png`,
                ),
                animations: 'disabled',
              });
          }
        }
        for (const [title, action, result] of [
          ['资料核对', '@ 带入', '@catalog-check'],
          ['研究步骤', '/ 带入', '/research'],
          ['参考面板', '打开面板', '打开面板'],
        ]) {
          const trigger = page.getByRole('button', {
            name: `查看${title}详情`,
            exact: true,
          });
          await trigger.press('Space');
          const detail = page.getByRole('dialog', { name: title, exact: true });
          await detail.getByText('随所属行业包统一启停').waitFor();
          expect(await detail.getByRole('switch').count()).toBe(0);
          await detail
            .getByRole('button', { name: action, exact: true })
            .click();
          expect(
            await page.locator('[aria-label="能力入口"]').textContent(),
          ).toBe(result);
          await page.keyboard.press('Escape');
          await detail.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              trigger.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
        }
        console.info('Vocational industry Chromium evidence:', out);
      } finally {
        await browser.close();
      }
    },
  );

  it(
    'renders the v4 directory and preserves scoped writes, keyboard behavior and native drafts',
    { timeout: 180_000 },
    async () => {
      const out = await vocationalArtifacts();
      const host = await startInstalledProfile(
        new URL('./fixtures/account-workbench-client.js', import.meta.url),
        {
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
          let nativePrompts = 0;
          page.on('request', (request) => {
            if (
              request.method() === 'POST' &&
              new URL(request.url()).pathname === '/api/session/prompt'
            )
              nativePrompts++;
          });
          page.on('websocket', (socket) =>
            socket.on('framesent', ({ payload }) => {
              if (payload.toString().includes('session/prompt'))
                nativePrompts++;
            }),
          );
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
            ({ target, peer, loginSessionId, accountId }) => {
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
              let readAuthority = new AbortController();
              window.addEventListener(
                'fixture-renew-vocational-authority',
                () => {
                  const previous = readAuthority;
                  readAuthority = new AbortController();
                  previous.abort();
                },
              );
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
              let directory = {
                workspace,
                roots: [{ target, signal: lifetime.signal }],
              } as NonNullable<
                ReturnType<Window['__a6Admission']['getDirectory']>
              >;
              window.addEventListener(
                'fixture-vocational-directory-update',
                (event) => {
                  const change = (
                    event as CustomEvent<{
                      writable?: boolean;
                      extraThread?: boolean;
                      hired?: {
                        employeeInstanceId: string;
                        displayName: string;
                      };
                      removedEmployeeId?: string;
                    }>
                  ).detail;
                  const workspace = directory.workspace!;
                  const extraId = 'd3020000-0000-4000-8000-000000000010';
                  const sessions =
                    change.extraThread === true
                      ? [
                          ...workspace.sessions,
                          {
                            ...workspace.sessions[0]!,
                            id: extraId,
                            title: '留档会话',
                          },
                        ]
                      : change.extraThread === false
                        ? workspace.sessions.filter(({ id }) => id !== extraId)
                        : workspace.sessions;
                  const employees = change.removedEmployeeId
                    ? workspace.employees.filter(
                        ({ instanceId }) =>
                          instanceId !== change.removedEmployeeId,
                      )
                    : [...workspace.employees];
                  if (change.hired) {
                    const { employeeInstanceId: id, displayName: name } =
                      change.hired;
                    const template = employees[0]!;
                    employees.push({
                      ...template,
                      id,
                      instanceId: id,
                      employeeId: id,
                      isDefault: false,
                      currentVersion: {
                        ...template.currentVersion,
                        id,
                        manifest: { ...template.currentVersion.manifest, name },
                      },
                    });
                  }
                  directory = {
                    ...directory,
                    workspace: {
                      ...workspace,
                      employees,
                      sessions,
                      writable: change.writable ?? workspace.writable,
                    },
                  };
                },
              );
              window.__a6Admission = {
                principal: {
                  organizationId: target.organizationId,
                  personId: target.personId,
                  vmId: target.vmId,
                },
                loginSessionId,
                accountId,
                signal: lifetime.signal,
                initial: target,
                sidebar: { createEmployee() {}, openEmployeeSettings() {} },
                getDirectory: () => directory,
                subscribeDirectory(listener) {
                  window.addEventListener(
                    'fixture-renew-vocational-authority',
                    listener,
                  );
                  window.addEventListener(
                    'fixture-vocational-directory-update',
                    listener,
                  );
                  return () => {
                    window.removeEventListener(
                      'fixture-renew-vocational-authority',
                      listener,
                    );
                    window.removeEventListener(
                      'fixture-vocational-directory-update',
                      listener,
                    );
                  };
                },
                queryReadAuthority: () => readAuthority.signal,
                brandMediaReadAuthority: () => readAuthority.signal,
                async openThread() {
                  throw Error('The fixture has one open native Session');
                },
              };
            },
            { target, peer, loginSessionId: uuid(8), accountId: uuid(9) },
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
          let canManage = true;
          let retiredTeamRequests = 0;
          let subagentInstalled = false;
          let subagentReadable = true;
          let subagentRevision = 1;
          let subagentEmployees = [peer];
          let holdSubagentRead: (() => Promise<void>) | undefined;
          let failPeerModules = true;
          let denyPeerModule = false;
          let awaitingBrandAnchor = false;
          const checkedBrandAnchor = Promise.withResolvers<void>();
          let heldBrandAnchor: Promise<void> | undefined;
          let vocationalReads = 0;
          let brandShelfReads = 0;
          let subagentStatusReads = 0;
          let heldPluginStatus: Promise<void> | undefined;
          const pluginStatusReads = () => [
            brandShelfReads,
            subagentStatusReads,
          ];
          let holdPeerModules = false;
          let holdBulkPeerRead = false;
          const bulkPeerRequested = Promise.withResolvers<void>();
          const bulkPeerReady = Promise.withResolvers<void>();
          let loseBrandReplyFor: string | undefined;
          let heldBrandWrite: Promise<void> | undefined;
          let subagentWriteGate:
            { started(): void; release: Promise<void> } | undefined;
          let subagentWrites = 0;
          let lostBrand:
            | {
                request: z.infer<typeof SetEmployeeModuleEnabledInputSchema>;
                receipt: EmployeeModuleBinding;
              }
            | undefined;
          let lostBrandReplays = 0;
          const peerModulesStarted = Promise.withResolvers<void>();
          const peerModulesReady = Promise.withResolvers<void>();
          const writes: unknown[] = [];
          const guidedSkillWrite = Promise.withResolvers<void>();
          const previewWrite = Promise.withResolvers<void>();
          let guidedSkillBlocked = false;
          let previews = 0;
          let preview: PersonalSkillPreviewResponse | undefined;
          let confirmations = 0;
          const library: PersonalSkillItem[] = [];
          let loseBulkSkillReply = false;
          let lostSkill:
            | {
                request: z.infer<typeof OfficialSkillWriteSchema>;
                receipt: z.infer<typeof OfficialSkillViewSchema>;
              }
            | undefined;
          let lostSkillReplays = 0;
          const repository = 'https://github.com/example/translation-review';
          const release = materialsSciencePackRelease;
          const { catalog, releaseDigest, volumes } = release;
          const installedIndustry = [
            {
              packId: release.packId,
              displayName: release.displayName,
              shortName: release.shortName,
              description: release.description,
              contentVersion: release.contentVersion,
              contractVersion: release.contractVersion,
              catalog,
              releaseDigest,
              memoryTierMiB: release.defaultMemoryTierMiB,
              volumes: [...volumes],
              revision: 1,
              volumeHealth: 'pending_host_probe',
              canManage: false,
              employees: [
                {
                  instanceId: target.employeeInstanceId,
                  enabled: true,
                  optedOut: false,
                  bindingRevision: null,
                  revokedAt: null,
                },
              ],
            },
          ] satisfies MeIndustryPacksResponse['packs'];
          let industryPacks: MeIndustryPacksResponse['packs'] = [];
          let pendingIndustry: Promise<void> | undefined;
          let failIndustryRead = false;
          let emptyIndustryReads = 0;
          let publishedIndustryReads = 0;
          await page.route('**/api/v1/me/industry-packs?*', async (route) => {
            const request = route.request();
            expect(request.method()).toBe('GET');
            expect(new URL(request.url()).searchParams.get('workspaceId')).toBe(
              target.workspaceId,
            );
            expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
              target.personId,
            );
            if (!industryPacks.length) emptyIndustryReads++;
            else publishedIndustryReads++;
            await pendingIndustry;
            if (failIndustryRead)
              return route.fulfill({ status: 503, json: {} });
            return route.fulfill({
              json: {
                organizationId: target.organizationId,
                workspaceId: target.workspaceId,
                viewerId: target.personId,
                packs: industryPacks,
              } satisfies MeIndustryPacksResponse,
            });
          });
          const queueUrl = '**/api/v1/me/native-task-queue?*';
          let holdQueue = false;
          let queueReadsDuringFailure = 0;
          let continuationIdle = false;
          let releaseOldQueue!: () => void;
          let releaseNewQueue!: () => void;
          const oldQueue = new Promise<void>((resolve) => {
            releaseOldQueue = resolve;
          });
          const newQueue = new Promise<void>((resolve) => {
            releaseNewQueue = resolve;
          });
          await page.route(queueUrl, async (route) => {
            const read = holdQueue ? ++queueReadsDuringFailure : 0;
            if (read === 1) await oldQueue;
            if (read === 2) await newQueue;
            await route.fulfill({
              json: {
                tasks: [],
                activeLimit: 4,
                nextCursor: null,
                continuationIdle: read < 2 || continuationIdle,
              },
            });
          });
          await page.route(
            '**/api/v1/employee-instances/*/modules?*',
            async (route) => {
              const url = new URL(route.request().url());
              const instance = url.pathname.split('/').at(-2)!;
              const ids = url.searchParams.getAll('employeeId');
              const shelf = url.searchParams.get('view') === 'vocational';
              if (shelf) {
                brandShelfReads++;
                expect(new Set(ids)).toEqual(
                  new Set(
                    mcpFixture
                      .workspaceEmployeeIds()
                      .filter(
                        (id) =>
                          id !== peer || !denyPeerModule || ids.includes(peer),
                      ),
                  ),
                );
                await heldPluginStatus;
              }
              const includesPeer = shelf
                ? ids.includes(peer)
                : instance === peer;
              if (shelf && includesPeer && denyPeerModule) {
                awaitingBrandAnchor = true;
                return route.fulfill({
                  status: 404,
                  headers: { 'x-allrice-panel-access-loss': 'employee' },
                  json: {},
                });
              }
              if (includesPeer && failPeerModules) {
                await route.fulfill({ status: 503, json: {} });
                return;
              }
              if (includesPeer && holdPeerModules) {
                peerModulesStarted.resolve();
                await peerModulesReady.promise;
              }
              if (includesPeer && holdBulkPeerRead) {
                bulkPeerRequested.resolve();
                await bulkPeerReady.promise;
              }
              const entry = (id: string) => {
                const binding = grants.get(id) ?? null;
                return {
                  descriptor: brandMediaModule,
                  binding,
                  available: true,
                  enabled: !!binding && !binding.revokedAt,
                };
              };
              return route.fulfill({
                json: shelf
                  ? {
                      bindings: ids.map((instanceId) => ({
                        instanceId,
                        entry: entry(instanceId),
                      })),
                    }
                  : { modules: [entry(instance)] },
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
              if (request.method() === 'HEAD' || request.method() === 'GET')
                vocationalReads++;
              if (request.method() === 'HEAD') {
                if (awaitingBrandAnchor) {
                  checkedBrandAnchor.resolve();
                  await heldBrandAnchor;
                }
                return route.fulfill({
                  status: 204,
                  headers: canManage
                    ? {}
                    : { 'x-allrice-panel-read-only': '1' },
                });
              }
              if (request.method() === 'GET') {
                await route.fulfill({
                  json: { employee, library, official },
                });
                return;
              }
              const payload: unknown = request.postDataJSON();
              expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
                target.personId,
              );
              expect(url.searchParams.get('threadId')).toBe(target.threadId);
              const parsed = OfficialSkillWriteSchema.safeParse(payload);
              if (!parsed.success) {
                const change =
                  VocationalSkillManageRequestSchema.parse(payload);
                const item = library.find(
                  ({ id }) => id === change.installationId,
                )!;
                expect(change.operation).toBe('disable');
                expect(change.expectedRevision).toBe(item.revision);
                expect(change).toMatchObject({ instanceId: peer });
                item.revision++;
                item.bindings = item.bindings.map((binding) => ({
                  ...binding,
                  enabled: false,
                  epoch: binding.epoch + 1,
                }));
                writes.push(change);
                await route.fulfill({ json: { skill: item } });
                return;
              }
              const body = parsed.data;
              writes.push(body);
              if (lostSkill?.request.requestId === body.requestId) {
                expect(body).toEqual(lostSkill.request);
                lostSkillReplays++;
                await route.fulfill({ json: { official: lostSkill.receipt } });
                return;
              }
              const item = official.find(
                ({ id }) => id === body.installationId,
              )!;
              if (
                body.operation === 'uninstall' &&
                body.expectedRevision !== item.revision
              ) {
                await route.fulfill({ status: 409, json: {} });
                return;
              }
              expect(body.expectedRevision).toBe(item.revision);
              if (item.name === 'brand-topic' && body.operation === 'install') {
                guidedSkillBlocked = true;
                await guidedSkillWrite.promise;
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
              if (loseBulkSkillReply && body.operation === 'disable') {
                loseBulkSkillReply = false;
                expect(body.instanceId).toBe(peer);
                lostSkill = { request: body, receipt: structuredClone(item) };
                await route.fulfill({ status: 503, json: {} });
                return;
              }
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
            } else if (url.pathname.endsWith('/team-task-plugin')) {
              retiredTeamRequests++;
              await route.fulfill({ status: 404 });
            } else if (url.pathname.endsWith('/subagent-plugin')) {
              if (request.method() === 'POST') {
                expect(request.postDataJSON()).toEqual({
                  operation: 'configure',
                  revision: subagentRevision,
                  employeeChanges: [{ employeeId: peer, enabled: false }],
                });
                if (subagentWriteGate) {
                  subagentWriteGate.started();
                  await subagentWriteGate.release;
                }
                subagentRevision++;
                subagentWrites++;
                subagentEmployees = [];
              }
              const json = {
                revision: subagentRevision,
                installed: subagentInstalled,
                enabledEmployeeIds: subagentEmployees,
              };
              if (request.method() === 'GET') {
                subagentStatusReads++;
                await heldPluginStatus;
                await holdSubagentRead?.();
                if (!subagentReadable) {
                  await route.fulfill({ status: 403, json: {} });
                  return;
                }
              }
              await route.fulfill({ json });
            } else if (
              url.pathname.endsWith('/modules') &&
              request.method() === 'POST'
            ) {
              const add = AddEmployeeModuleInputSchema.safeParse(
                request.postDataJSON(),
              );
              if (add.success) {
                const expectedEmployee = grants.has(target.employeeInstanceId)
                  ? peer
                  : target.employeeInstanceId;
                expect(url.pathname).toBe(
                  `/api/v1/d-entry/panels/${expectedEmployee}/modules`,
                );
                expect(url.searchParams.get('threadId')).toBe(
                  expectedEmployee === peer ? null : target.threadId,
                );
                expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
                  target.personId,
                );
                expect(add.data.instanceId).toBe(expectedEmployee);
                expect(add.data.workspaceId).toBe(target.workspaceId);
                expect(add.data.release).toEqual(brandMediaRelease);
                expect(grants.has(expectedEmployee)).toBe(false);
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
                grants.set(expectedEmployee, binding);
                await route.fulfill({ json: { binding, replayed: false } });
                return;
              }
              const body = SetEmployeeModuleEnabledInputSchema.parse(
                request.postDataJSON(),
              );
              if (lostBrand?.request.requestId === body.requestId) {
                expect(body).toEqual(lostBrand.request);
                lostBrandReplays++;
                await route.fulfill({
                  json: { binding: lostBrand.receipt, replayed: true },
                });
                return;
              }
              const binding = grants.get(body.instanceId)!;
              expect(url.pathname).toBe(
                `/api/v1/d-entry/panels/${body.instanceId}/modules`,
              );
              expect(url.searchParams.get('threadId')).toBe(
                body.instanceId === target.employeeInstanceId
                  ? target.threadId
                  : null,
              );
              expect(body.expectedRevision).toBe(binding.revision);
              expect(body.release).toEqual(brandMediaRelease);
              writes.push(body);
              await heldBrandWrite;
              const changed = {
                ...binding,
                revision: binding.revision + 1,
                revokedAt: body.enabled ? null : '2026-12-01T16:00:00Z',
              };
              grants.set(body.instanceId, changed);
              if (loseBrandReplyFor === body.instanceId) {
                loseBrandReplyFor = undefined;
                lostBrand = { request: body, receipt: changed };
                await route.fulfill({ status: 503, json: {} });
                return;
              }
              await route.fulfill({
                json: { binding: changed, replayed: false },
              });
            } else {
              await route.fulfill({ status: 404, json: {} });
            }
          });
          await routeManagedAccountEntry(page, host.origin);
          const mcpFixture = await installVocationalMcpFixture(
            page,
            { ...target, origin: host.origin, loginSessionId: uuid(8) },
            [
              {
                employeeInstanceId: target.employeeInstanceId,
                displayName: '小 A',
              },
              { employeeInstanceId: peer, displayName: '产品策划' },
            ],
          );
          const dockKey = `dsh.sidebar-right.v1.${target.nativeSessionId}`;
          const storedDockKey =
            'allrice:d-entry:conversation:v1:' +
            [
              uuid(8),
              target.organizationId,
              target.personId,
              target.workspaceId,
              target.employeeInstanceId,
              target.threadId,
            ].join('/') +
            '/' +
            dockKey;
          await page.addInitScript(
            ({ sessionId, key }) => {
              if (sessionStorage.getItem(key)) return;
              const files = 'allrice-employee-panels.files';
              const workflow = 'allrice-employee-panels.workflow';
              sessionStorage.setItem(
                key,
                JSON.stringify({
                  bySession: {
                    [sessionId]: {
                      minted: 3,
                      layout: {
                        rootId: 'pane1',
                        activePaneId: 'pane1',
                        floats: [],
                        expanded: false,
                        mode: 'push',
                        nodes: {
                          pane1: {
                            id: 'pane1',
                            kind: 'pane',
                            host: 'dock',
                            tabs: ['tab2', 'tab3'],
                            activeTabId: 'tab3',
                          },
                        },
                        tabs: {
                          tab2: {
                            id: 'tab2',
                            kind: files,
                            contentId: `sidebar://${files}`,
                            title: '交付成果',
                          },
                          tab3: {
                            id: 'tab3',
                            kind: workflow,
                            contentId: `sidebar://${workflow}`,
                            title: '旧能力标签',
                          },
                        },
                      },
                    },
                  },
                }),
              );
            },
            { sessionId: target.nativeSessionId, key: storedDockKey },
          );
          const licenseRead = Promise.withResolvers<void>();
          pendingIndustry = licenseRead.promise;
          holdQueue = true;
          await page.goto(host.origin);
          await page.waitForFunction(() => !!window.__a6Observed);
          expect(
            await page.evaluate(
              async () => (await window.__a6Runtime.started).state,
            ),
          ).toBe('ready');
          const welcome = page.getByRole('region', { name: '新建对话引导' });
          await welcome.getByRole('button', { name: /^使用指南/ }).waitFor();
          await expect
            .poll(() =>
              page.evaluate(
                ({ sessionId, key }) => {
                  const saved = JSON.parse(localStorage.getItem(key)!);
                  const tabs = saved.bySession[sessionId].layout.tabs;
                  return {
                    active: window.__a6Observed.inspect().active,
                    tabs: Object.keys(tabs).sort(),
                  };
                },
                { sessionId: target.nativeSessionId, key: dockKey },
              ),
            )
            .toEqual({ active: target.nativeSessionId, tabs: ['tab2'] });
          const cardOrder = () =>
            welcome
              .locator('[data-guide-page]')
              .evaluateAll((cards) =>
                cards.map((card) => card.getAttribute('data-guide-page')),
              );
          const updateGuide = (event: string) =>
            page.evaluate(
              (name) => window.dispatchEvent(new Event(name)),
              event,
            );
          const subagentChanged = `allrice.subagent-plugin:${target.organizationId}:${target.personId}`;
          try {
            await welcome.getByRole('button', { name: /^使用指南/ }).waitFor();
            expect(await cardOrder()).toEqual(['apps', 'guide']);
          } finally {
            pendingIndustry = undefined;
            licenseRead.resolve();
          }
          industryPacks = installedIndustry;
          await updateGuide('allrice:industry-pack-changed');
          await expect.poll(cardOrder).toEqual(['industry', 'apps', 'guide']);
          const industryCard = welcome.getByRole('button', {
            name: /^科研专用能力/,
          });
          await industryCard.click();
          const science = welcome.locator('[data-guide-detail="industry"]');
          await science
            .getByRole('heading', { name: '科研专用能力' })
            .waitFor();
          const example = catalog.examples[0]!;
          await science.getByRole('button', { name: example.title }).click();
          const scienceExample = page.getByRole('dialog', {
            name: example.title,
            exact: true,
          });
          await scienceExample
            .getByText(example.draftPrompt, { exact: true })
            .waitFor();
          await scienceExample.getByRole('button', { name: '关闭' }).click();
          await scienceExample.waitFor({ state: 'hidden' });
          const backFromGuide = welcome.getByRole('button', {
            name: '返回新会话',
            exact: true,
          });
          await backFromGuide.click();
          subagentInstalled = true;
          await updateGuide(subagentChanged);
          await expect.poll(cardOrder).toEqual(['industry', 'apps', 'guide']);
          industryPacks = [];
          await updateGuide('allrice:industry-pack-changed');
          await expect.poll(cardOrder).toEqual(['apps', 'guide']);
          await welcome.getByRole('button', { name: /^应用插件/ }).click();
          await welcome.getByRole('button', { name: /^团队协作/ }).waitFor();
          subagentEmployees = [target.employeeInstanceId];
          await updateGuide(subagentChanged);
          await welcome.getByRole('button', { name: /^子智能体/ }).click();
          const subagentExample = page.getByRole('dialog', {
            name: '子智能体',
          });
          await subagentExample.getByText(/并行核对资料中的关键结论/).waitFor();
          subagentEmployees = [peer];
          await subagentExample
            .getByRole('button', { name: '用这个示例' })
            .click();
          await welcome.getByText('当前员工暂时无法使用子智能体。').waitFor();
          subagentEmployees = [target.employeeInstanceId];
          await updateGuide(subagentChanged);
          await welcome.getByRole('button', { name: /^子智能体/ }).click();
          const useExample = subagentExample.getByRole('button', {
            name: '用这个示例',
          });
          const subagentDraft = page.locator(
            '[data-composer-input][contenteditable="true"]',
          );
          const beforeRevocation = await subagentDraft.innerText();
          const useStarted = Promise.withResolvers<void>();
          const releaseOldGrant = Promise.withResolvers<void>();
          const refreshStarted = Promise.withResolvers<void>();
          const releaseNewGrant = Promise.withResolvers<void>();
          holdSubagentRead = () => {
            useStarted.resolve();
            return releaseOldGrant.promise;
          };
          try {
            await useExample.click();
            await awaitBrowserGate(
              useStarted.promise,
              'subagent example grant',
            );
            subagentEmployees = [peer];
            subagentRevision++;
            holdSubagentRead = () => {
              refreshStarted.resolve();
              return releaseNewGrant.promise;
            };
            await page.evaluate(
              ({ topic, workspaceId, employeeId }) => {
                const channel = new BroadcastChannel(topic);
                channel.postMessage({ workspaceId, employees: [employeeId] });
                channel.close();
              },
              {
                topic: subagentChanged,
                workspaceId: target.workspaceId,
                employeeId: target.employeeInstanceId,
              },
            );
            await awaitBrowserGate(
              refreshStarted.promise,
              'subagent grant refresh',
            );
            // Finish the click while its fresh authorization response is held.
            releaseOldGrant.resolve();
            await expect
              .poll(() =>
                useExample.evaluateAll((buttons) =>
                  buttons.every((button) => !button.matches(':disabled')),
                ),
              )
              .toBe(true);
            expect(await subagentDraft.innerText()).toBe(beforeRevocation);
          } finally {
            holdSubagentRead = undefined;
            releaseOldGrant.resolve();
            releaseNewGrant.resolve();
          }
          await subagentExample.waitFor({ state: 'hidden' });
          await backFromGuide.click();
          subagentInstalled = false;
          await updateGuide(subagentChanged);
          await expect.poll(cardOrder).toEqual(['apps', 'guide']);
          failPeerModules = false;
          grants.set(
            peer,
            EmployeeModuleBindingSchema.parse({
              organizationId: target.organizationId,
              ownerId: target.personId,
              workspaceId: target.workspaceId,
              instanceId: peer,
              release: brandMediaRelease,
              revision: 1,
              enabledAt: '2026-12-01T16:00:00Z',
              revokedAt: null,
            }),
          );
          await updateGuide('allrice.employee-plugin-directory-changed');
          await expect.poll(cardOrder).toEqual(['apps', 'guide']);
          await welcome.getByRole('button', { name: /^应用插件/ }).click();
          await welcome.getByRole('button', { name: /^团队协作/ }).waitFor();
          expect(
            await welcome.getByRole('button', { name: /^子智能体/ }).count(),
          ).toBe(0);
          expect(
            await welcome.getByRole('button', { name: /^品牌自媒体/ }).count(),
          ).toBe(0);
          await backFromGuide.click();
          grants.delete(peer);
          await updateGuide('allrice.employee-plugin-directory-changed');
          await expect.poll(cardOrder).toEqual(['apps', 'guide']);
          failPeerModules = true;
          // The remaining catalog cases start from the original installed Subagent fixture.
          subagentInstalled = true;
          await updateGuide(subagentChanged);
          await expect.poll(cardOrder).toEqual(['apps', 'guide']);
          const readSession = () =>
            page.evaluate(() => {
              const observed = window.__a6Observed!;
              const { account, active } = observed.inspect();
              return { account, active, generation: observed.generation() };
            });
          const draft = page.locator(
            '[data-composer-input][contenteditable="true"]',
          );
          async function clearDraft() {
            await draft.press('ControlOrMeta+a');
            await draft.press('Backspace');
            await expect
              .poll(async () => (await draft.innerText()).trim())
              .toBe('');
          }
          const continuationProbe = join(
            host.root,
            'fixture-plugin/continuation-model-calls.txt',
          );
          await writeFile(continuationProbe, '0');
          await expect.poll(() => queueReadsDuringFailure).toBe(1);
          await draft.fill('验证模型中断。');
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
          const continueDraft = page.getByRole('button', {
            name: '填入续办草稿',
          });
          await page.getByText('PI_AI_ERROR', { exact: true }).waitFor();
          releaseOldQueue();
          await expect.poll(() => queueReadsDuringFailure).toBe(2);
          expect(await continueDraft.count()).toBe(0);
          const unsettled = page.waitForResponse(queueUrl);
          releaseNewQueue();
          expect((await (await unsettled).json()).continuationIdle).toBe(false);
          expect(await continueDraft.count()).toBe(0);
          continuationIdle = true;
          try {
            await continueDraft.waitFor();
          } catch (cause) {
            const chat = await page
              .locator('[data-conversation-content]')
              .innerText();
            throw new Error(
              `No continuation action after ${nativePrompts} native prompts. ${chat}\n${errors.join('\n')}`,
              { cause },
            );
          }
          const promptsBeforeContinuation = nativePrompts;
          expect(await readFile(continuationProbe, 'utf8')).toBe('1');
          await draft.fill('请保留这段原输入。');
          await continueDraft.click();
          await page.getByText('当前对话已有草稿，原输入已保留。').waitFor();
          expect(await draft.innerText()).toBe('请保留这段原输入。');
          await clearDraft();
          await continueDraft.dblclick();
          await expect
            .poll(() => draft.innerText())
            .toMatch(/^请接着处理上一轮中断的任务。/);
          const continued = await draft.innerText();
          await continueDraft.click();
          expect(await draft.innerText()).toBe(continued);
          const failureRow = page.locator(
            '[data-chat-flow-kind="turn-error"] [role="status"]',
          );
          const inlineNotice = page
            .locator('[data-chat-flow-kind="turn-tail"]')
            .getByRole('status');
          await capture(page, continueDraft, out, 'continuation', {
            verify: async () => {
              await expect
                .poll(() => inlineNotice.textContent())
                .toBe('当前对话已有草稿，原输入已保留。');
              const row = (await failureRow.boundingBox())!;
              const action = (await continueDraft.boundingBox())!;
              const notice = (await inlineNotice.boundingBox())!;
              expect(action.x).toBeCloseTo(row.x, 0);
              expect(action.width).toBeLessThan(row.width / 2);
              expect(notice.x + notice.width).toBeLessThanOrEqual(
                row.x + row.width + 0.5,
              );
              expect(
                await page
                  .locator('[data-composer-seat]')
                  .getByText('当前对话已有草稿，原输入已保留。')
                  .count(),
              ).toBe(0);
              expect(
                await failureRow
                  .locator('code')
                  .evaluate(
                    (code) =>
                      getComputedStyle(code).lineHeight ===
                      getComputedStyle(code.parentElement!).lineHeight,
                  ),
              ).toBe(true);
            },
          });
          expect(nativePrompts).toBe(promptsBeforeContinuation);
          expect(await readFile(continuationProbe, 'utf8')).toBe('1');
          await draft.fill('验证连接中断提示。');
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
          const interruption = page.getByRole('alert').filter({
            hasText: '模型连接中断。请检查当前输出，再继续对话。',
          });
          await interruption.waitFor();
          await continueDraft.waitFor();
          await capture(page, interruption, out, 'model-connection', {
            verify: async () => {
              expect(
                await page.getByText('terminated', { exact: true }).count(),
              ).toBe(0);
              expect(
                await failureRow
                  .getByText('PI_AI_ERROR', { exact: true })
                  .count(),
              ).toBe(1);
              expect(await readFile(continuationProbe, 'utf8')).toBe('2');
              expect(nativePrompts).toBe(promptsBeforeContinuation + 1);
            },
          });
          const composerMessage = '另一条原生输入提示也和输入框对齐。';
          await page.evaluate(
            (text) => window.__a6Observed!.notifyComposer(text),
            composerMessage,
          );
          const composerNotice = page
            .locator('[data-composer-seat]')
            .getByText(composerMessage, { exact: true });
          await capture(page, composerNotice, out, 'native-composer-notice', {
            verify: async () => {
              const card = (await page
                .locator('[data-composer-card]')
                .boundingBox())!;
              const notice = (await composerNotice.boundingBox())!;
              expect(notice.x).toBeCloseTo(card.x, 0);
              expect(notice.width).toBeCloseTo(card.width, 0);
            },
          });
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

          const shelf = page.getByRole('region', {
            name: '职业技能',
            exact: true,
          });
          const tabs = shelf.getByRole('tablist', { name: '职业技能类型' });
          const filters = shelf.getByRole('tablist', { name: '通用技能筛选' });
          const select = (name: RegExp) =>
            tabs.getByRole('tab', { name }).click();
          const stale = async () =>
            page.clock.setFixedTime(
              (await page.evaluate(() => Date.now())) + 300_500,
            );
          const renewPanelAuthority = () =>
            page.evaluate(() => {
              window.dispatchEvent(
                new Event('fixture-renew-vocational-authority'),
              );
            });
          const card = (name: string) =>
            shelf.getByRole('article', { name, exact: true });
          const detail = (name: string) =>
            card(name).getByRole('button', {
              name: '查看' + name + '详情',
              exact: true,
            });
          const dialog = (name: string) =>
            page.getByRole('dialog', { name, exact: true });

          const pluginCards = shelf.getByRole('article');
          const rects = () =>
            pluginCards.evaluateAll((cards) =>
              cards.map((node) => node.getBoundingClientRect().toJSON()),
            );
          const loadingRects: Awaited<ReturnType<typeof rects>>[] = [];
          const firstPluginReply = Promise.withResolvers<void>();
          const prefetched = pluginStatusReads().map((count) => count + 1);
          failPeerModules = false;
          heldPluginStatus = firstPluginReply.promise;
          try {
            await page
              .getByRole('button', { name: '职业技能', exact: true })
              .hover();
            await expect.poll(pluginStatusReads).toEqual(prefetched);
            expect(await shelf.count()).toBe(0);
            const coldIndustryReply = Promise.withResolvers<void>();
            pendingIndustry = coldIndustryReply.promise;
            try {
              await openCatalog(page);
              await select(/^行业能力 /);
              await shelf
                .getByRole('status', { name: '正在读取行业解决方案' })
                .waitFor();
              expect(await shelf.getByRole('article').count()).toBe(0);
            } finally {
              pendingIndustry = undefined;
              coldIndustryReply.resolve();
            }
            await select(/^应用插件 /);
            const skeletons = shelf.locator(
              '[data-slot="plugin-status-skeleton"]',
            );
            expect(await skeletons.count()).toBe(2);
            expect(await shelf.getByText('正在读取插件状态…').count()).toBe(0);
            expect(
              await skeletons.evaluateAll((nodes) =>
                nodes.map((node) => {
                  const { width, height } = node.getBoundingClientRect();
                  return { width, height };
                }),
              ),
            ).toEqual(Array(2).fill({ width: 40, height: 12 }));
            await capture(page, shelf, out, 'plugin-status-loading', {
              columns: 3,
              verify: async () => {
                loadingRects.push(await rects());
              },
            });
            expect(pluginStatusReads()).toEqual(prefetched);
          } finally {
            heldPluginStatus = undefined;
            firstPluginReply.resolve();
          }
          await card('品牌自媒体')
            .getByRole('button', { name: '安装', exact: true })
            .waitFor();
          await card('团队协作').getByText('已内置', { exact: true }).waitFor();
          await card('子智能体')
            .getByRole('button', { name: '已安装', exact: true })
            .waitFor();
          expect(
            await shelf.locator('[data-slot="plugin-status-skeleton"]').count(),
          ).toBe(0);
          await capture(page, shelf, out, 'plugin-status-loaded', {
            columns: 3,
            verify: async () => {
              expect(await rects()).toEqual(loadingRects.shift());
            },
          });
          const beforeTabSwitch = vocationalReads;
          const watchShelf = await shelf.evaluateHandle((element) => {
            let flashed = false;
            const observer = new MutationObserver(() => {
              flashed ||=
                element.querySelector(
                  '[data-slot="vocational-catalog-skeleton"]',
                ) !== null;
            });
            observer.observe(element, { subtree: true, childList: true });
            return () => {
              observer.disconnect();
              return flashed || !element.isConnected;
            };
          });
          try {
            await select(/^通用技能 /);
            expect(await card('Office 文档处理').isVisible()).toBe(true);
            await select(/^应用插件 /);
            expect(await card('子智能体').isVisible()).toBe(true);
            expect(pluginStatusReads()).toEqual(prefetched);
            expect(vocationalReads).toBe(beforeTabSwitch);
            expect(await watchShelf.evaluate((stop) => stop())).toBe(false);
          } finally {
            await watchShelf.dispose();
          }

          const brandDirectoryChanged = () =>
            page.evaluate(() =>
              window.dispatchEvent(
                new Event('allrice.employee-plugin-directory-changed'),
              ),
            );
          denyPeerModule = true;
          const anchorReply = Promise.withResolvers<void>();
          heldBrandAnchor = anchorReply.promise;
          try {
            await brandDirectoryChanged();
            await awaitBrowserGate(
              checkedBrandAnchor.promise,
              'anchor access after a batch denial',
            );
            expect(await shelf.getByRole('article').count()).toBe(0);
            anchorReply.resolve();
            await select(/^应用插件 /);
            await shelf
              .getByRole('region', { name: '品牌自媒体状态' })
              .getByText('暂时无法读取启用状态。', { exact: true })
              .waitFor();
            await card('子智能体')
              .getByRole('button', { name: '已安装', exact: true })
              .click();
            const narrowed = dialog('子智能体');
            expect(
              await narrowed.getByRole('switch', { name: '产品策划' }).count(),
            ).toBe(0);
            await narrowed
              .getByRole('button', { name: '关闭', exact: true })
              .click();
          } catch (error) {
            await writeFile(
              join(out, 'batch-denial-failure.json'),
              JSON.stringify(
                {
                  text: await shelf.innerText().catch(() => ''),
                  reads: pluginStatusReads(),
                  errors,
                },
                null,
                2,
              ),
            );
            throw error;
          } finally {
            heldBrandAnchor = undefined;
            anchorReply.resolve();
            denyPeerModule = false;
            await renewPanelAuthority();
          }
          await select(/^应用插件 /);
          await card('品牌自媒体')
            .getByRole('button', { name: '安装', exact: true })
            .waitFor();
          await select(/^通用技能 /);

          try {
            await card('Office 文档处理')
              .getByText('已内置', { exact: true })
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
              .getByRole('tab', { name: /^应用插件 / })
              .getAttribute('aria-selected'),
          ).toBe('true');
          await select(/^通用技能 /);
          const allFilter = filters.getByRole('tab', { name: /^全部 / });
          const installedFilter = filters.getByRole('tab', {
            name: /^已安装 /,
          });
          const mineFilter = filters.getByRole('tab', { name: /^我的添加 / });
          expect(await allFilter.getAttribute('aria-selected')).toBe('true');
          await allFilter.press('ArrowUp');
          expect(await mineFilter.getAttribute('aria-selected')).toBe('true');
          await mineFilter.press('Home');
          expect(await installedFilter.getAttribute('aria-selected')).toBe(
            'true',
          );
          expect(await card('前端设计').count()).toBe(0);
          await installedFilter.press('ArrowDown');
          expect(await mineFilter.getAttribute('aria-selected')).toBe('true');
          await mineFilter.press('ArrowDown');
          expect(await allFilter.getAttribute('aria-selected')).toBe('true');
          await card('前端设计').waitFor();
          const catalogGridRects = await shelf
            .getByRole('region', { name: '研究与证据', exact: true })
            .locator('[data-slot="workbench-capability-grid"]')
            .evaluate((grid) =>
              Array.from(grid.children)
                .slice(0, 3)
                .map((child) => {
                  const box = child.getBoundingClientRect();
                  return { left: box.left, right: box.right, width: box.width };
                }),
            );
          expect(catalogGridRects).toHaveLength(3);
          expect(
            await filters.evaluate((el) => getComputedStyle(el).position),
          ).toBe('sticky');
          const scrollerMetrics = await shelf.evaluate((el) => {
            el.scrollTop = 520;
            const pageBox = el.getBoundingClientRect();
            const sidebar = el.querySelector(
              '[role="tablist"][aria-label="通用技能筛选"]',
            )!;
            const sidebarBox = sidebar.getBoundingClientRect();
            const scrolledMid = {
              scrollTop: el.scrollTop,
              relTop: sidebarBox.top - pageBox.top,
              maxScroll: el.scrollHeight - el.clientHeight,
            };
            el.scrollTop = el.scrollHeight;
            const bottomBox = sidebar.getBoundingClientRect();
            return {
              scrolledMid,
              bottomScrollTop: el.scrollTop,
              bottomRelTop: bottomBox.top - pageBox.top,
            };
          });
          expect(scrollerMetrics.scrolledMid.maxScroll).toBeGreaterThan(200);
          expect(scrollerMetrics.scrolledMid.scrollTop).toBeGreaterThan(200);
          expect(scrollerMetrics.scrolledMid.relTop).toBeCloseTo(20, 0);
          expect(scrollerMetrics.bottomRelTop).toBeCloseTo(20, 0);
          await shelf.evaluate((el) => {
            el.scrollTop = 520;
          });
          await page.mouse.move(0, 0);
          await page.screenshot({
            path: join(out, 'skills-sticky-scrolled-1440-light.png'),
            animations: 'disabled',
            caret: 'hide',
          });
          // Non-vacuous scroll-to-top alignment check: use a viewport height
          // where the destination tab (`已安装`) still overflows the scroller
          // so browser clamping alone cannot bring the heading back into view.
          await page.setViewportSize({ width: 1440, height: 480 });
          await shelf.evaluate((el) => {
            el.scrollTop = 520;
          });
          await filters.getByRole('tab', { name: /^已安装 / }).click();
          const afterCategoryClick = await shelf.evaluate((el) => {
            const pageBox = el.getBoundingClientRect();
            const heading = el.querySelector(
              'section[aria-label="文档办公"] h2',
            );
            return {
              scrollTop: el.scrollTop,
              maxScroll: el.scrollHeight - el.clientHeight,
              headingVisibleTop: heading
                ? heading.getBoundingClientRect().top - pageBox.top
                : -999,
            };
          });
          expect(afterCategoryClick.maxScroll).toBeGreaterThan(120);
          expect(afterCategoryClick.scrollTop).toBeLessThan(520);
          expect(afterCategoryClick.headingVisibleTop).toBeGreaterThanOrEqual(
            18,
          );
          expect(afterCategoryClick.headingVisibleTop).toBeLessThanOrEqual(40);
          await page.setViewportSize({ width: 1440, height: 900 });
          await filters.getByRole('tab', { name: /^全部 / }).click();
          await shelf.evaluate((el) => {
            el.scrollTop = 0;
          });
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

          await detail('Office 文档处理').press('Enter');
          const skills = dialog('Office 文档处理');
          await skills
            .getByText('基础内置技能，已为 1 位员工提供。', { exact: true })
            .waitFor();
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
          const quick = dialog('安装前端设计');
          await quick.waitFor();
          expect(writes).toHaveLength(0);
          expect(await dialog('前端设计').count()).toBe(0);
          await capture(page, quick, out, 'quick-install', {
            dialogWidth: 432,
          });
          const all = quick.getByRole('checkbox', {
            name: '全选',
            exact: true,
          });
          const mixed = () =>
            all.evaluate((input: HTMLInputElement) => input.indeterminate);
          await all.press('Space');
          await expect.poll(() => all.isChecked()).toBe(true);
          await quick
            .getByRole('switch', { name: '产品策划', exact: true })
            .click();
          expect(await mixed()).toBe(true);
          expect(await all.isChecked()).toBe(false);
          await all.click();
          expect(await all.isChecked()).toBe(true);
          await all.click();
          expect(await all.isChecked()).toBe(false);
          await quick.getByRole('button', { name: '确认安装' }).click();
          await dialog('前端设计')
            .getByRole('button', { name: '关闭' })
            .click();
          await card('前端设计')
            .getByRole('button', { name: '已安装', exact: true })
            .waitFor();
          await select(/^通用技能 /);
          await card('品牌选题').waitFor();
          await capture(page, shelf, out, 'skills-with-brand-topic', {
            columns: 3,
          });
          await card('品牌选题').click({ position: { x: 12, y: 60 } });
          const flow = dialog('品牌选题');
          await capture(page, flow, out, 'brand-topic-detail', {
            dialogWidth: 640,
          });
          await flow.getByRole('button', { name: '安装', exact: true }).click();
          const installFlow = dialog('安装品牌选题');
          await expect
            .poll(async () => (await installFlow.boundingBox())?.width)
            .toBe(432);
          try {
            await installFlow
              .getByRole('button', { name: '确认安装', exact: true })
              .click();
            await expect.poll(() => guidedSkillBlocked).toBe(true);
            await page.keyboard.press('Escape');
            expect(await installFlow.isVisible()).toBe(true);
            expect(
              await installFlow
                .getByRole('button', { name: '关闭', exact: true })
                .isDisabled(),
            ).toBe(true);
          } finally {
            guidedSkillWrite.resolve();
          }
          await flow
            .getByRole('switch', { name: '小 A', exact: true })
            .waitFor();
          await flow.getByRole('button', { name: '卸载', exact: true }).click();
          const uninstall = dialog('卸载“品牌选题”？');
          await expect
            .poll(async () => (await uninstall.boundingBox())?.width)
            .toBe(528);
          const guidedSkillItem = official.find(
            ({ name }) => name === 'brand-topic',
          )!;
          guidedSkillItem.revision++;
          guidedSkillItem.state = 'uninstalled';
          const confirmUninstall = uninstall.getByRole('button', {
            name: '确认卸载',
            exact: true,
          });
          await confirmUninstall.click();
          await uninstall
            .getByText('技能状态已变化，请返回详情核对。')
            .waitFor();
          expect(await confirmUninstall.isDisabled()).toBe(true);
          await uninstall
            .getByRole('button', { name: '取消', exact: true })
            .click();
          await flow.getByRole('button', { name: '安装', exact: true }).click();
          await installFlow
            .getByRole('button', { name: '确认安装', exact: true })
            .click();
          await flow
            .getByRole('switch', { name: '小 A', exact: true })
            .press('Escape');
          await flow.waitFor({ state: 'hidden' });
          await shelf.waitFor();

          const media = card('品牌自媒体');
          const plugin = dialog('品牌自媒体');
          const brandStatus = shelf.getByRole('region', {
            name: '品牌自媒体状态',
          });
          failPeerModules = true;
          await brandDirectoryChanged();
          expect(mcpFixture.directoryReads()).toBe(0);
          await select(/^员工启停 /);
          await brandStatus
            .getByRole('button', { name: '重新读取启用状态' })
            .waitFor();
          const currentRow = shelf.getByRole('region', {
            name: '小 A',
            exact: true,
          });
          const currentBulk = currentRow.getByRole('checkbox', {
            name: '全选',
          });
          expect(await currentBulk.isDisabled()).toBe(true);
          failPeerModules = false;
          await brandStatus
            .getByRole('button', { name: '重新读取启用状态' })
            .click();
          await select(/^应用插件 /);
          await media
            .getByRole('button', { name: '安装', exact: true })
            .click();
          const installBrand = dialog('安装品牌自媒体');
          const installA = installBrand.getByRole('switch', { name: '小 A' });
          const installB = installBrand.getByRole('switch', {
            name: '产品策划',
          });
          expect(await installA.isEnabled()).toBe(true);
          expect(await installB.isEnabled()).toBe(true);
          await installA.click();
          await installBrand.getByRole('button', { name: '确认安装' }).click();
          await plugin
            .getByRole('button', { name: '打开面板', exact: true })
            .waitFor();
          expect(grants.get(target.employeeInstanceId)?.revokedAt).toBeNull();
          await plugin
            .getByRole('button', { name: '关闭', exact: true })
            .click();

          failPeerModules = false;
          holdPeerModules = true;
          await stale();
          const beforeBatch = brandShelfReads;
          try {
            await select(/^员工启停 /);
            await awaitBrowserGate(
              peerModulesStarted.promise,
              'the held BrandMedia shelf read',
            );
            const pendingEmployeeTabs = shelf.getByRole('tablist', {
              name: '员工列表',
            });
            const pendingPeerTab = pendingEmployeeTabs.getByRole('tab', {
              name: '产品策划 —',
              exact: true,
            });
            await pendingPeerTab.waitFor();
            await pendingPeerTab.click();
            expect(
              await shelf
                .getByRole('region', { name: '产品策划', exact: true })
                .getByRole('checkbox', { name: '全选' })
                .isDisabled(),
            ).toBe(true);
            await pendingEmployeeTabs
              .getByRole('tab', { name: /^小 A / })
              .click();
            await select(/^应用插件 /);
            expect(brandShelfReads).toBe(beforeBatch + 1);
            await media
              .getByText(`AllRice 官方 · ${brandMediaRelease.contentVersion}`)
              .waitFor();
            await detail('品牌自媒体').click();
            expect(
              await plugin.getByRole('checkbox', { name: '全选' }).isDisabled(),
            ).toBe(true);
            expect(
              await plugin
                .getByRole('switch', { name: '小 A', exact: true })
                .isDisabled(),
            ).toBe(true);
            await plugin
              .getByRole('button', { name: '关闭', exact: true })
              .click();
            await plugin.waitFor({ state: 'hidden' });
          } finally {
            holdPeerModules = false;
            peerModulesReady.resolve();
          }
          await media
            .getByRole('button', { name: '已安装', exact: true })
            .waitFor();
          await capture(page, shelf, out, 'plugins', { columns: 3 });
          await capture(page, shelf, out, 'plugins-installed-hover', {
            hoverInstalled: media,
          });
          await detail('品牌自媒体').click();
          await capture(page, plugin, out, 'plugin-detail', {
            dialogWidth: 432,
          });
          const brandToggle = plugin.getByRole('switch', {
            name: '小 A',
            exact: true,
          });
          const switchTop = (await brandToggle.boundingBox())!.y;
          const brandWrite = Promise.withResolvers<void>();
          heldBrandWrite = brandWrite.promise;
          try {
            await brandToggle.click();
            await plugin
              .getByRole('status')
              .filter({ hasText: '正在更新' })
              .waitFor();
            expect(await brandToggle.getAttribute('aria-checked')).toBe(
              'false',
            );
            expect((await brandToggle.boundingBox())!.y).toBeCloseTo(
              switchTop,
              0,
            );
            await capture(page, plugin, out, 'plugin-updating', {
              dialogWidth: 432,
            });
          } finally {
            heldBrandWrite = undefined;
            brandWrite.resolve();
          }
          await expect
            .poll(() => brandToggle.getAttribute('aria-checked'))
            .toBe('false');
          expect(
            await plugin
              .getByRole('button', { name: '打开面板', exact: true })
              .count(),
          ).toBe(0);
          expect(
            grants.get(target.employeeInstanceId)?.revokedAt,
          ).not.toBeNull();
          await plugin
            .getByRole('status')
            .filter({ hasText: '已更新' })
            .waitFor();
          expect((await brandToggle.boundingBox())!.y).toBeCloseTo(
            switchTop,
            0,
          );
          await page.keyboard.press('Escape');
          await plugin.waitFor({ state: 'hidden' });
          await media
            .getByText(`AllRice 官方 · ${brandMediaRelease.contentVersion}`)
            .waitFor();
          expect(
            await media
              .getByRole('button', { name: '打开面板', exact: true })
              .count(),
          ).toBe(0);
          const configure = dialog('团队协作');
          const child = card('子智能体');
          await child.getByText(/^DSH 原生 · \d/).waitFor();
          await child
            .getByRole('button', { name: '已安装', exact: true })
            .click();
          const childManage = dialog('子智能体');
          expect(
            await childManage.getByRole('switch', { checked: true }).count(),
          ).toBe(1);
          await childManage
            .getByRole('button', { name: '保存', exact: true })
            .waitFor();
          await childManage
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await childManage.waitFor({ state: 'hidden' });
          await detail('团队协作').click();
          await configure.getByText('委派进度', { exact: true }).waitFor();
          expect(await configure.getByRole('switch').count()).toBe(0);
          expect(
            await configure
              .getByRole('button', { name: /^(安装|卸载|保存)$/u })
              .count(),
          ).toBe(0);
          await configure
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await configure.waitFor({ state: 'hidden' });
          expect(retiredTeamRequests).toBe(0);

          const childInstalled = child.getByRole('button', {
            name: '已安装',
            exact: true,
          });
          const anchorSwitch = childManage.getByRole('switch', {
            name: '小 A',
            exact: true,
          });
          const invalidateSubagent = () => updateGuide(subagentChanged);
          await detail('子智能体').click();
          await childManage
            .getByRole('button', { name: '卸载', exact: true })
            .click();
          const childRemoval = dialog('卸载子智能体？');
          const confirmRemove = childRemoval.getByRole('button', {
            name: '确认卸载',
            exact: true,
          });
          expect(await confirmRemove.isEnabled()).toBe(true);
          subagentRevision++;
          subagentEmployees = [peer, target.employeeInstanceId];
          await invalidateSubagent();
          await childRemoval
            .getByText('员工授权已变化，请返回详情核对后再卸载。')
            .waitFor();
          expect(await confirmRemove.isDisabled()).toBe(true);
          expect(subagentWrites).toBe(0);
          await childRemoval
            .getByRole('button', { name: '取消', exact: true })
            .click();
          await expect
            .poll(() => anchorSwitch.getAttribute('aria-checked'))
            .toBe('true');
          subagentRevision++;
          subagentEmployees = [peer];
          await invalidateSubagent();
          await expect
            .poll(() => anchorSwitch.getAttribute('aria-checked'))
            .toBe('false');
          await childManage
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await childManage.waitFor({ state: 'hidden' });

          const panelDenied = shelf.getByText(
            '当前账号或员工的面板权限已变化。',
            {
              exact: true,
            },
          );
          const panelRetry = shelf.getByRole('button', {
            name: '重试',
            exact: true,
          });
          await childInstalled.click();
          await childManage.waitFor();
          subagentReadable = false;
          await invalidateSubagent();
          await childManage.waitFor({ state: 'hidden' });
          await panelDenied.waitFor();
          expect(subagentWrites).toBe(0);
          expect(await shelf.getByRole('article').count()).toBe(0);
          expect(await panelRetry.count()).toBe(0);
          subagentReadable = true;
          await renewPanelAuthority();
          await select(/^应用插件 /);
          await childInstalled.waitFor();

          const lateSubagentNotices: unknown[] = [];
          await page.exposeFunction(
            'observeLateSubagentSave',
            (detail: unknown) => {
              lateSubagentNotices.push(detail);
            },
          );
          await page.evaluate((topic) => {
            const channel = new BroadcastChannel(topic);
            channel.addEventListener(
              'message',
              (event) => {
                void (
                  window as typeof window & {
                    observeLateSubagentSave(detail: unknown): Promise<void>;
                  }
                ).observeLateSubagentSave(event.data);
                channel.close();
              },
              { once: true },
            );
            window.addEventListener('pagehide', () => channel.close(), {
              once: true,
            });
          }, subagentChanged);
          await childInstalled.click();
          await childManage
            .getByRole('switch', { name: '产品策划', exact: true })
            .click();
          const lateSaveStarted = Promise.withResolvers<void>();
          const lateSaveReply = Promise.withResolvers<void>();
          subagentWriteGate = {
            started: lateSaveStarted.resolve,
            release: lateSaveReply.promise,
          };
          try {
            await childManage
              .getByRole('button', { name: '保存', exact: true })
              .click();
            await awaitBrowserGate(
              lateSaveStarted.promise,
              'the pending Subagent mutation',
            );
            subagentReadable = false;
            await invalidateSubagent();
            await childManage.waitFor({ state: 'hidden' });
            await panelDenied.waitFor();
          } finally {
            subagentWriteGate = undefined;
            lateSaveReply.resolve();
          }
          await expect
            .poll(() => lateSubagentNotices)
            .toEqual([{ workspaceId: target.workspaceId, employees: [peer] }]);
          expect(subagentWrites).toBe(1);
          expect(await childInstalled.count()).toBe(0);
          expect(await panelRetry.count()).toBe(0);
          subagentRevision++;
          subagentEmployees = [peer];
          subagentReadable = true;
          await renewPanelAuthority();
          await select(/^应用插件 /);
          await childInstalled.waitFor();

          // Preserve a legacy enabled resource-bearing import so bulk disable
          // proves it can revoke an unavailable capability.
          const legacy = library[0]!;
          const legacyBinding = {
            id: uuid(99),
            instanceId: peer,
            workspaceId: target.workspaceId,
            enabled: true,
            epoch: 1,
            label: '产品策划',
          };
          legacy.bindings = [legacyBinding];
          await shelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();
          await shelf.waitFor({ state: 'hidden' });
          await openCatalog(page);
          await select(/^员工启停 /);
          const employeeTabs = shelf.getByRole('tablist', { name: '员工列表' });
          const currentTab = employeeTabs.getByRole('tab', { name: /^小 A / });
          const peerTab = employeeTabs.getByRole('tab', { name: /^产品策划 / });
          expect(await currentTab.getAttribute('aria-selected')).toBe('true');
          expect(await peerTab.getAttribute('aria-selected')).toBe('false');
          expect(
            await employeeTabs.evaluate((el) => getComputedStyle(el).position),
          ).toBe('sticky');
          const a = shelf.getByRole('switch', {
            name: '小 A · 文档共创',
            exact: true,
          });
          await a.waitFor();
          expect(await a.getAttribute('aria-checked')).toBe('true');
          const thumb = a.locator('[data-slot="workbench-switch-thumb"]');
          expect(
            await thumb.evaluate((node) => getComputedStyle(node).borderWidth),
          ).toBe('0px');
          expect(
            await thumb.evaluate((node) => getComputedStyle(node).boxShadow),
          ).not.toBe('none');
          const employeeGridRects = await shelf
            .locator('[data-vocational-employee-bindings]')
            .first()
            .evaluate((grid) =>
              Array.from(grid.children)
                .slice(0, 3)
                .map((child) => {
                  const box = child.getBoundingClientRect();
                  return { left: box.left, right: box.right, width: box.width };
                }),
            );
          expect(employeeGridRects).toHaveLength(3);
          for (let col = 0; col < 3; col++) {
            expect(employeeGridRects[col]!.left).toBeCloseTo(
              catalogGridRects[col]!.left,
              0,
            );
            expect(employeeGridRects[col]!.width).toBeCloseTo(
              catalogGridRects[col]!.width,
              0,
            );
          }
          const employeeGridHeights = await shelf
            .locator('[data-vocational-employee-bindings]')
            .first()
            .evaluate((grid) =>
              Array.from(grid.children).map(
                (child) => child.getBoundingClientRect().height,
              ),
            );
          expect(employeeGridHeights.length).toBeGreaterThanOrEqual(4);
          for (const h of employeeGridHeights) {
            expect(h).toBeCloseTo(employeeGridHeights[0]!, 0);
            expect(h).toBeGreaterThanOrEqual(36);
            expect(h).toBeLessThanOrEqual(38);
          }
          await page.setViewportSize({ width: 1160, height: 900 });
          await expect
            .poll(() =>
              shelf
                .locator('[data-vocational-employee-bindings]')
                .first()
                .evaluate(
                  (el) =>
                    getComputedStyle(el).gridTemplateColumns.split(' ').length,
                ),
            )
            .toBe(2);
          // Leave enough scroll distance after removing the retired group.
          await page.setViewportSize({ width: 1440, height: 320 });
          const empSticky = await shelf.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
            const pageBox = el.getBoundingClientRect();
            const sidebar = el.querySelector(
              '[role="tablist"][aria-label="员工列表"]',
            )!;
            return {
              scrollTop: el.scrollTop,
              relTop: sidebar.getBoundingClientRect().top - pageBox.top,
            };
          });
          expect(empSticky.scrollTop).toBeGreaterThan(80);
          expect(empSticky.relTop).toBeCloseTo(20, 0);
          await page.setViewportSize({ width: 1440, height: 900 });
          await shelf.evaluate((el) => {
            el.scrollTop = 0;
          });
          await capture(page, shelf, out, 'employee-controls', {
            columns: 3,
            gridSelector: '[data-vocational-employee-bindings]',
          });
          await page.evaluate(() => window.__a6Observed!.setTheme('light'));
          await page.waitForFunction(
            () => !document.body.hasAttribute('data-ds-dark-theme'),
          );
          const skillsGroupToggle = shelf
            .getByRole('region', { name: '通用技能', exact: true })
            .getByRole('button', { name: /^通用技能 / });
          const pluginGroup = shelf.getByRole('region', {
            name: '应用插件',
            exact: true,
          });
          const pluginsBeforeCollapse = (await pluginGroup.boundingBox())!.y;
          expect(await skillsGroupToggle.getAttribute('aria-expanded')).toBe(
            'true',
          );
          await skillsGroupToggle.click();
          expect(await skillsGroupToggle.getAttribute('aria-expanded')).toBe(
            'false',
          );
          const skillsPanelId =
            (await skillsGroupToggle.getAttribute('aria-controls'))!;
          expect(
            await shelf
              .locator(`[id="${skillsPanelId}"]`)
              .evaluate((el) => el.hasAttribute('hidden')),
          ).toBe(true);
          expect((await pluginGroup.boundingBox())!.y).toBeLessThan(
            pluginsBeforeCollapse,
          );
          await page.mouse.move(0, 0);
          await page.screenshot({
            path: join(out, 'employee-collapsed-1440-light.png'),
            animations: 'disabled',
            caret: 'hide',
          });
          // Collapse state persists across switching employees in the left sidebar.
          await peerTab.click();
          expect(await peerTab.getAttribute('aria-selected')).toBe('true');
          expect(await skillsGroupToggle.getAttribute('aria-expanded')).toBe(
            'false',
          );
          await page.mouse.move(0, 0);
          await page.screenshot({
            path: join(out, 'employee-peer-collapsed-1440-light.png'),
            animations: 'disabled',
            caret: 'hide',
          });
          await page.setViewportSize({ width: 390, height: 844 });
          await page.evaluate(() => window.__a6Observed!.setTheme('dark'));
          await page.waitForFunction(() =>
            document.body.hasAttribute('data-ds-dark-theme'),
          );
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBe(390);
          await expect
            .poll(() =>
              employeeTabs.evaluate((el) => ({
                position: getComputedStyle(el).position,
                flexDirection: getComputedStyle(el).flexDirection,
                orientation: el.getAttribute('data-orientation'),
              })),
            )
            .toEqual({
              position: 'static',
              flexDirection: 'row',
              orientation: 'horizontal',
            });
          await page.mouse.move(0, 0);
          await page.screenshot({
            path: join(out, 'employee-collapsed-390-dark.png'),
            animations: 'disabled',
            caret: 'hide',
          });
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.evaluate(() => window.__a6Observed!.setTheme('light'));
          await page.waitForFunction(
            () => !document.body.hasAttribute('data-ds-dark-theme'),
          );
          await skillsGroupToggle.click();
          expect(await skillsGroupToggle.getAttribute('aria-expanded')).toBe(
            'true',
          );
          await currentTab.click();
          expect(await skillsGroupToggle.getAttribute('aria-expanded')).toBe(
            'true',
          );
          const countBeforeToggle = await currentTab.innerText();
          await a.click();
          await expect.poll(() => a.getAttribute('aria-checked')).toBe('false');
          await a
            .locator('xpath=ancestor::li[1]')
            .getByRole('status')
            .filter({ hasText: '已更新' })
            .waitFor();
          expect(await currentTab.innerText()).not.toBe(countBeforeToggle);
          expect(writes).toHaveLength(6);

          await peerTab.click();
          await shelf
            .getByRole('button', { name: '停用绑定', exact: true })
            .waitFor();
          await page.mouse.move(0, 0);
          await page.screenshot({
            path: join(out, 'employee-peer-expanded-1440-light.png'),
            animations: 'disabled',
            caret: 'hide',
          });
          await page.evaluate(() => window.__a6Observed!.setTheme('dark'));
          await page.waitForFunction(() =>
            document.body.hasAttribute('data-ds-dark-theme'),
          );
          const b = shelf.getByRole('switch', {
            name: '产品策划 · 文档共创',
            exact: true,
          });
          await b.waitFor();
          expect(await b.getAttribute('aria-checked')).toBe('true');
          const peerBrand = shelf.getByRole('switch', {
            name: '产品策划 · 品牌自媒体',
            exact: true,
          });
          await peerBrand.waitFor();
          expect(await peerBrand.getAttribute('aria-checked')).toBe('false');
          expect(grants.has(peer)).toBe(false);
          const previouslyRevoked = grants.get(target.employeeInstanceId);
          expect(previouslyRevoked?.revokedAt).toBe('2026-12-01T16:00:00Z');
          await peerBrand.click();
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

          await currentTab.click();
          const brandReconcile = brandStatus.getByRole('button', {
            name: '核对上次操作',
            exact: true,
          });
          loseBrandReplyFor = target.employeeInstanceId;
          const currentBrand = currentRow.getByRole('switch', {
            name: '小 A · 品牌自媒体',
            exact: true,
          });
          const currentBrandStatus = currentBrand
            .locator('xpath=ancestor::li[1]')
            .getByRole('status');
          await currentBrand.click();
          await brandReconcile.waitFor();
          await currentBrandStatus.filter({ hasText: '更新未确认' }).waitFor();
          await page.screenshot({
            path: join(out, 'employee-update-unconfirmed-1440-dark.png'),
            animations: 'disabled',
          });
          expect(lostBrand?.request).toMatchObject({
            instanceId: target.employeeInstanceId,
            enabled: true,
          });
          expect(await currentBulk.isDisabled()).toBe(true);
          await peerTab.click();
          const peerRow = shelf.getByRole('region', {
            name: '产品策划',
            exact: true,
          });
          const readyBulk = peerRow.getByRole('checkbox', {
            name: '全选',
            exact: true,
          });
          await readyBulk.waitFor();
          await expect.poll(() => readyBulk.isEnabled()).toBe(true);
          await currentTab.click();
          await brandReconcile.click();
          await currentBrandStatus.filter({ hasText: '已更新' }).waitFor();
          await expect
            .poll(() => currentBrand.getAttribute('aria-checked'))
            .toBe('true');
          expect(lostBrandReplays).toBe(1);
          await peerTab.click();

          expect(
            await readyBulk.evaluate(
              (input: HTMLInputElement) => input.indeterminate,
            ),
          ).toBe(true);
          await readyBulk.click();
          await expect.poll(() => readyBulk.isChecked()).toBe(true);
          loseBulkSkillReply = true;
          await readyBulk.click();
          const reconcile = shelf.getByRole('button', {
            name: '核对上次操作',
            exact: true,
          });
          await reconcile.waitFor();
          expect(lostSkill?.request).toMatchObject({
            instanceId: peer,
            operation: 'disable',
          });
          expect(retiredTeamRequests).toBe(0);
          expect(grants.get(peer)?.revokedAt).toBeNull();
          const other = grants.get(target.employeeInstanceId)!;
          grants.set(other.instanceId, {
            ...other,
            revision: other.revision + 1,
          });
          const refreshed = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname ===
              `/api/v1/employee-instances/${other.instanceId}/modules`,
          );
          await brandDirectoryChanged();
          expect((await refreshed).status()).toBe(200);
          loseBrandReplyFor = peer;
          await reconcile.click();
          const resumeBatch = shelf.getByRole('button', {
            name: '核对并继续批量设置',
            exact: true,
          });
          await resumeBatch.waitFor();
          expect(lostBrand?.request).toMatchObject({
            instanceId: peer,
            enabled: false,
          });
          expect(retiredTeamRequests).toBe(0);
          expect(subagentEmployees).toEqual([peer]);
          await shelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();
          await shelf.waitFor({ state: 'hidden' });
          await openCatalog(page);
          await resumeBatch.waitFor();
          await select(/^员工启停 /);
          await expect.poll(() => brandReconcile.isEnabled()).toBe(true);
          const writesBeforeResuming = subagentWrites;
          const subagentWriteStarted = Promise.withResolvers<void>();
          const releaseSubagentWrite = Promise.withResolvers<void>();
          subagentWriteGate = {
            started: subagentWriteStarted.resolve,
            release: releaseSubagentWrite.promise,
          };
          try {
            await resumeBatch.click();
            await awaitBrowserGate(
              subagentWriteStarted.promise,
              'the remaining subagent mutation',
            );
            expect(subagentEmployees).toEqual([peer]);
            expect(
              await peerRow
                .getByRole('switch', { name: '产品策划 · 团队协作' })
                .count(),
            ).toBe(0);
            await shelf
              .getByRole('button', { name: '返回聊天', exact: true })
              .click();
            await shelf.waitFor({ state: 'hidden' });
            await openCatalog(page);
            await resumeBatch.waitFor();
            expect(await resumeBatch.isDisabled()).toBe(true);
            expect(subagentWrites).toBe(writesBeforeResuming);
          } finally {
            subagentWriteGate = undefined;
            releaseSubagentWrite.resolve();
          }
          await expect.poll(() => lostBrandReplays).toBe(2);
          await expect
            .poll(() => subagentWrites)
            .toBe(writesBeforeResuming + 1);
          await expect.poll(() => subagentEmployees).toEqual([]);
          await expect.poll(() => resumeBatch.isEnabled()).toBe(true);
          await resumeBatch.click();
          await resumeBatch.waitFor({ state: 'hidden' });
          expect(subagentWrites).toBe(writesBeforeResuming + 1);
          await select(/^员工启停 /);
          await expect
            .poll(() => peerBrand.getAttribute('aria-checked'))
            .toBe('false');
          await peerRow
            .getByRole('button', { name: '停用绑定', exact: true })
            .waitFor({ state: 'hidden' });
          await peerRow.getByText('不可开启', { exact: true }).waitFor();
          expect(legacy.bindings[0]?.enabled).toBe(false);
          expect(lostSkillReplays).toBe(1);
          expect(retiredTeamRequests).toBe(0);
          expect(await readyBulk.isChecked()).toBe(false);
          expect(
            await readyBulk.evaluate(
              (input: HTMLInputElement) => input.indeterminate,
            ),
          ).toBe(false);
          await select(/^应用插件 /);
          await detail('品牌自媒体').click();
          const pluginA = plugin.getByRole('switch', {
            name: '小 A',
            exact: true,
          });
          const pluginB = plugin.getByRole('switch', {
            name: '产品策划',
            exact: true,
          });
          await pluginA.click();
          await expect
            .poll(() => pluginA.getAttribute('aria-checked'))
            .toBe('false');
          await plugin
            .getByRole('status')
            .filter({ hasText: '已更新' })
            .waitFor();
          expect(await pluginB.getAttribute('aria-checked')).toBe('false');
          const revisionBeforeSelection = grants.get(peer)?.revision;
          loseBrandReplyFor = target.employeeInstanceId;
          const allBrand = plugin.getByRole('checkbox', {
            name: '全选',
            exact: true,
          });
          holdBulkPeerRead = true;
          const continueBrandSelection = plugin.getByRole('button', {
            name: '继续设置',
            exact: true,
          });
          try {
            await allBrand.click();
            await awaitBrowserGate(
              bulkPeerRequested.promise,
              'the held BrandMedia reconciliation read',
            );
            const replay = plugin.getByRole('button', {
              name: '核对上次操作',
              exact: true,
            });
            expect(await replay.isDisabled()).toBe(true);
            expect(grants.get(peer)?.revision).toBe(revisionBeforeSelection);
            expect(lostBrandReplays).toBe(2);
          } finally {
            holdBulkPeerRead = false;
            bulkPeerReady.resolve();
          }
          await plugin
            .getByRole('button', { name: '核对上次操作', exact: true })
            .click();
          await continueBrandSelection.waitFor();
          expect(grants.get(peer)?.revision).toBe(revisionBeforeSelection);
          await continueBrandSelection.click();
          await expect.poll(() => allBrand.isChecked()).toBe(true);
          expect(grants.get(peer)?.revokedAt).toBeNull();
          expect(grants.get(peer)?.revision).toBe(revisionBeforeSelection! + 1);
          expect(lostBrandReplays).toBe(3);
          await plugin
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          const confirmedWrites = writes.length;

          await select(/^行业能力 /);
          try {
            await shelf
              .getByText('暂无已发布的行业能力。', { exact: true })
              .waitFor();
          } catch (error) {
            await writeFile(
              join(out, 'failed-industry-empty.json'),
              JSON.stringify(
                { emptyIndustryReads, text: await shelf.innerText(), errors },
                null,
                2,
              ),
            );
            throw error;
          }
          expect(emptyIndustryReads).toBeGreaterThan(0);
          expect(
            await shelf.getByRole('tablist', { name: '行业能力包' }).count(),
          ).toBe(0);

          // Hold the background GET so the PUT receipt alone must keep the
          // live picker, focus and saved status in place.
          industryPacks = installedIndustry.map((pack) => ({
            ...pack,
            canManage: true,
          }));
          const industryPut = `**/api/v1/me/industry-packs/${release.packId}/employees`;
          let industryWrites = 0;
          await page.route(industryPut, async (route) => {
            expect(route.request().method()).toBe('PUT');
            expect(route.request().postDataJSON()).toEqual({
              workspaceId: target.workspaceId,
              employeeIds: [target.employeeInstanceId],
              enabled: false,
              expectedRevision: installedIndustry[0]!.revision,
            });
            industryWrites++;
            const updated = industryPacks[0]!;
            const employees = updated.employees.map((employee) => ({
              ...employee,
              enabled: false,
              optedOut: true,
              bindingRevision: 1,
              revokedAt: new Date().toISOString(),
            }));
            industryPacks = [{ ...updated, employees }];
            return route.fulfill({
              json: {
                organizationId: target.organizationId,
                workspaceId: target.workspaceId,
                viewerId: target.personId,
                packId: release.packId,
                revision: updated.revision,
                employees,
              },
            });
          });
          const publishIndustryChange = () =>
            page.evaluate(() =>
              window.dispatchEvent(new Event('allrice:industry-pack-changed')),
            );
          await publishIndustryChange();
          const writablePicker = shelf.getByRole('region', {
            name: '按员工启用',
            exact: true,
          });
          const writableToggle = writablePicker.getByRole('button', {
            name: /^按员工启用 /,
          });
          await writableToggle.click();
          const employeeSwitch = writablePicker.getByRole('switch', {
            name: '小 A',
            exact: true,
          });
          expect(await employeeSwitch.getAttribute('aria-checked')).toBe(
            'true',
          );
          const switchNode = await employeeSwitch.elementHandle();
          const skeletonWatch = await shelf.evaluateHandle((element) => {
            const selector = '[data-slot="vocational-catalog-skeleton"]';
            let flashed = false;
            const observer = new MutationObserver((mutations) => {
              flashed ||= mutations.some(({ addedNodes }) =>
                [...addedNodes].some(
                  (node) =>
                    node instanceof Element &&
                    (node.matches(selector) || node.querySelector(selector)),
                ),
              );
            });
            observer.observe(element, { childList: true, subtree: true });
            return { observer, flashed: () => flashed };
          });
          const afterIndustryWrite = Promise.withResolvers<void>();
          pendingIndustry = afterIndustryWrite.promise;
          try {
            const revalidation = page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname ===
                '/api/v1/me/industry-packs',
            );
            const revalidationStarted = page.waitForRequest(
              (request) =>
                new URL(request.url()).pathname === '/api/v1/me/industry-packs',
            );
            await employeeSwitch.focus();
            await employeeSwitch.press('Space');
            await revalidationStarted;
            await writablePicker
              .getByRole('status', { name: '小 A · 已更新', exact: true })
              .waitFor();
            expect(industryWrites).toBe(1);
            expect(await writableToggle.getAttribute('aria-expanded')).toBe(
              'true',
            );
            expect(await employeeSwitch.getAttribute('aria-checked')).toBe(
              'false',
            );
            expect(
              await switchNode.evaluate(
                (element) => element === element.ownerDocument.activeElement,
              ),
            ).toBe(true);
            afterIndustryWrite.resolve();
            const refreshedIndustry = await revalidation;
            expect(refreshedIndustry.ok()).toBe(true);
            await refreshedIndustry.finished();
            await page.evaluate(
              () =>
                new Promise<void>((resolve) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve()),
                  ),
                ),
            );
            await writablePicker
              .getByRole('status', { name: '小 A · 已更新', exact: true })
              .waitFor();
            expect(
              await skeletonWatch.evaluate(({ flashed }) => flashed()),
            ).toBe(false);
          } catch (error) {
            await writeFile(
              join(out, 'failed-industry-write.txt'),
              JSON.stringify(
                { industryWrites, text: await shelf.innerText(), errors },
                null,
                2,
              ),
            );
            throw error;
          } finally {
            pendingIndustry = undefined;
            afterIndustryWrite.resolve();
            await skeletonWatch.evaluate(({ observer }) =>
              observer.disconnect(),
            );
            await skeletonWatch.dispose();
            await switchNode.dispose();
            await page.unroute(industryPut);
          }
          industryPacks = [];
          const withdrawnIndustry = Promise.withResolvers<void>();
          pendingIndustry = withdrawnIndustry.promise;
          try {
            await publishIndustryChange();
            await shelf
              .getByRole('status', { name: '正在读取行业解决方案' })
              .waitFor();
            expect(await shelf.getByRole('article').count()).toBe(0);
          } finally {
            pendingIndustry = undefined;
            withdrawnIndustry.resolve();
          }

          await page.setViewportSize({ width: 1440, height: 900 });
          await exerciseVocationalMcp(page, shelf, mcpFixture, peer, {
            directory: join(out, 'mcp-services-1440.png'),
            employee: join(out, 'mcp-employee-bindings-1440.png'),
            feishuReauthorization: (dialog) =>
              capture(page, dialog, out, 'mcp-feishu-reauthorization'),
          });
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
          await expect.poll(() => add.count()).toBe(0);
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
          await page.evaluate(() =>
            window.dispatchEvent(
              new Event('allrice.employee-plugin-directory-changed'),
            ),
          );
          const beforeReadOnly = pluginStatusReads();
          await page
            .getByRole('button', { name: '职业技能', exact: true })
            .hover();
          await expect
            .poll(pluginStatusReads)
            .toEqual([beforeReadOnly[0]! + 1, ...beforeReadOnly.slice(1)]);
          await openCatalog(page);
          await select(/^应用插件 /);
          await card('品牌自媒体')
            .getByText('已安装', { exact: true })
            .waitFor();
          expect(
            await card('子智能体').getByText('已安装', { exact: true }).count(),
          ).toBe(0);
          expect(
            await card('团队协作').getByText('已安装', { exact: true }).count(),
          ).toBe(0);
          expect(pluginStatusReads()).toEqual([
            beforeReadOnly[0]! + 1,
            ...beforeReadOnly.slice(1),
          ]);
          await select(/^通用技能 /);
          await card('前端设计')
            .getByText(/^官方技能 · \d/)
            .waitFor();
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
          expect(writes).toHaveLength(confirmedWrites);
          expect(promptRequests).toBe(0);
          await dialog('前端设计')
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await shelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();

          // Exercise the release through the installed catalog and native composer.
          await shelf.waitFor({ state: 'hidden' });
          // The native @ menu also searches the active employee's files.
          await page.route(
            '**/api/v1/d-entry/panels/' +
              target.employeeInstanceId +
              '/deliverables?*',
            async (route) => {
              expect(route.request().method()).toBe('GET');
              return route.fulfill({
                json: {
                  viewerId: target.personId,
                  files: [],
                  quotableFileIds: [],
                  employees: [],
                  nextCursor: null,
                },
              });
            },
          );
          // The industry backend may still have a writable projection after
          // the skill panel has already established the newer read-only role.
          const olderWritablePacks = installedIndustry.map((pack) => ({
            ...pack,
            canManage: true,
          }));
          industryPacks = olderWritablePacks;

          await stale();
          const industryReply = page.waitForResponse(
            (response) =>
              response.ok() &&
              new URL(response.url()).pathname === '/api/v1/me/industry-packs',
          );
          await page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:industry-pack-changed')),
          );
          await openCatalog(page);
          expect(
            await industryReply.then((response) => response.json()),
          ).toMatchObject({
            packs: [{ packId: release.packId }],
          });
          await expect.poll(() => publishedIndustryReads).toBeGreaterThan(0);
          const industry = page.getByRole('tab', { name: /^行业能力 1/ });
          try {
            await industry.click();
          } catch (error) {
            await writeFile(
              join(out, 'failed-industry-publication.json'),
              JSON.stringify(
                {
                  emptyIndustryReads,
                  publishedIndustryReads,
                  text: await shelf.innerText(),
                  errors,
                },
                null,
                2,
              ),
            );
            throw error;
          }
          const groupFilters = shelf.getByRole('group', {
            name: '行业内容分类筛选',
          });
          await groupFilters
            .getByRole('button', { name: /^全部内容 / })
            .waitFor();
          const industryReadsBeforeTabSwitch = publishedIndustryReads;
          await select(/^通用技能 /);
          await industry.click();
          expect(await groupFilters.isVisible()).toBe(true);
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => done()),
                ),
              ),
          );
          expect(publishedIndustryReads).toBe(industryReadsBeforeTabSwitch);
          const heights = await groupFilters
            .getByRole('button')
            .evaluateAll((items) =>
              items.map((item) => item.getBoundingClientRect().height),
            );
          expect(new Set(heights).size).toBe(1);
          const packPicker = shelf.getByRole('region', {
            name: '按员工启用',
            exact: true,
          });
          const packToggle = packPicker.getByRole('button', {
            name: /^按员工启用 /,
          });
          expect(await packToggle.getAttribute('aria-expanded')).toBe('false');
          await capture(page, shelf, out, 'materials-overview', { columns: 3 });
          await packToggle.click();
          expect(
            await packPicker.getByRole('switch').first().isDisabled(),
          ).toBe(true);
          await capture(page, shelf, out, 'materials-employee-picker');
          await packToggle.click();

          const changedIndustry = Promise.withResolvers<void>();
          pendingIndustry = changedIndustry.promise;
          failIndustryRead = true;
          try {
            await page.evaluate(() =>
              window.dispatchEvent(new Event('allrice:industry-pack-changed')),
            );
            await shelf
              .getByRole('status', { name: '正在读取行业解决方案' })
              .waitFor();
            expect(await shelf.getByRole('article').count()).toBe(0);
            changedIndustry.resolve();
            await shelf
              .getByText('暂时无法读取行业解决方案。', { exact: true })
              .waitFor();
            expect(await shelf.getByRole('article').count()).toBe(0);
          } finally {
            pendingIndustry = undefined;
            failIndustryRead = false;
            changedIndustry.resolve();
          }
          industryPacks = installedIndustry;
          await shelf
            .getByRole('button', { name: '重试', exact: true })
            .click();
          await groupFilters.waitFor();

          const quality = catalog.qualityRules[0]!.name;
          await detail(quality).click();
          const rule = dialog(quality);
          expect(
            await rule
              .locator('[data-without-footer]')
              .evaluate((node) => getComputedStyle(node).paddingBlockEnd),
          ).toBe('20px');
          await capture(page, rule, out, 'materials-quality-rule');
          await rule.getByRole('button', { name: '关闭', exact: true }).click();
          const model = catalog.models.find((item) => item.id === 'chgnet')!;
          const name = model.name + ' ' + model.version;
          await detail(name).click();
          const modelDialog = dialog(name);
          await modelDialog.getByText(model.summary, { exact: true }).waitFor();
          const volume = volumes.find(
            (item) => item.artifactId === model.volumeArtifactId,
          )!;
          await modelDialog
            .getByText(volume.artifactId, { exact: true })
            .waitFor();
          await modelDialog
            .getByText(
              volume.digest.slice(0, 18) + '…' + volume.digest.slice(-6),
              { exact: true },
            )
            .waitFor();
          expect(
            await modelDialog
              .getByRole('button', { name: '引用到对话' })
              .isDisabled(),
          ).toBe(true);
          await modelDialog.getByText('需要的环境或资源待挂载。').waitFor();
          const modelText = await modelDialog.innerText();
          if (process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR)
            await capture(page, modelDialog, out, model.id);
          await modelDialog
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await shelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();
          for (const [title, task] of [
            ['pymatgen + ASE 2026.10.24 / 3.30.0', '请用 pymatgen'],
            ['SSSP 赝势与材料基础参考集', '请从 SSSP 参考集中'],
            ['MatterSim-v1 1M 1.2.2', '请用 MatterSim'],
          ] as const) {
            if (title !== 'pymatgen + ASE 2026.10.24 / 3.30.0')
              await clearDraft();
            await openCatalog(page);
            await industry.click();
            await detail(title).click();
            const surface = dialog(title);
            const quote = surface.getByRole('button', { name: '引用到对话' });
            const example = surface.getByRole('button', { name: task });
            expect(await quote.isEnabled()).toBe(true);
            expect(await example.isEnabled()).toBe(true);
            await surface
              .getByText(
                '所需资源会在员工环境启动时验封。草稿会先核对挂载和版本。',
              )
              .waitFor();
            if (title.startsWith('pymatgen')) {
              await quote.click();
              await surface
                .getByText('当前对话有草稿或正在提交，原输入已保留。')
                .waitFor();
              await surface
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              await shelf
                .getByRole('button', { name: '返回聊天', exact: true })
                .click();
              expect(await draft.innerText()).toBe('请保留这段原输入。');
              await clearDraft();
              await openCatalog(page);
              await industry.click();
              await detail(title).click();
            }
            await capture(
              page,
              surface,
              out,
              `materials-reference-${title.split(' ')[0]}`,
            );
            if (title.startsWith('MatterSim')) {
              await quote.click();
              await expect
                .poll(() => draft.innerText())
                .toContain('请参考 MatterSim');
            } else {
              await example.click();
              await expect.poll(() => draft.innerText()).toContain(task);
            }
            expect(await draft.innerText()).toMatch(/^请先核对所需的只读资源/);
          }
          const drafts: string[] = [];
          const mentions: string[] = [];
          for (const id of [
            'example-mat01-qe',
            'example-mat05-lammps',
            'example-mat08-mlip',
          ]) {
            const example = catalog.examples.find((item) => item.id === id)!;
            const skill = catalog.skills.find(
              (item) => item.id === example.skillId,
            )!;
            expect(skill.exampleTask).toBe(example.draftPrompt);
            for (const item of [skill, example]) {
              await clearDraft();
              await openCatalog(page);
              await industry.click();
              await detail(item.title).click();
              const surface = dialog(item.title);
              await surface
                .getByText(example.draftPrompt, { exact: true })
                .waitFor();
              if (process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR)
                await capture(page, surface, out, item.id);
              await surface.getByRole('button', { name: '用这个例子' }).click();
              await surface.waitFor({ state: 'hidden' });
              await expect
                .poll(() => draft.innerText())
                .toBe(example.draftPrompt);
              drafts.push(await draft.innerText());
            }
            await clearDraft();
            await draft.click();
            await draft.pressSequentially('@' + example.matId);
            await expect
              .poll(() => draft.innerText())
              .toBe('@' + example.matId);
            await page
              .locator('[data-trigger-menu]')
              .getByRole('option', { name: example.title })
              .click();
            await expect
              .poll(() => draft.innerText())
              .toBe(example.draftPrompt);
            mentions.push(await draft.innerText());
          }
          expect(await readSession()).toEqual(originalSession);
          expect(promptRequests).toBe(0);
          expect(writes).toHaveLength(confirmedWrites);
          await writeFile(
            join(out, 'materials.json'),
            JSON.stringify(
              {
                releaseDigest,
                drafts,
                mentions,
                model: modelText,
                promptRequests,
              },
              null,
              2,
            ),
          );

          await shelf.waitFor({ state: 'hidden' });
          // Test changes to the roster after the existing employee-write and collapse checks.
          const desktopViewport = page.viewportSize()!;
          await openCatalog(page);
          try {
            await page.setViewportSize({ width: 390, height: 844 });
            await select(/^通用技能 /);
            const back = shelf.getByRole('button', {
              name: '返回聊天',
              exact: true,
            });
            expect(
              await back.evaluate((node) => {
                const panel = node.closest('[data-global-panel]')!;
                return {
                  padding: getComputedStyle(panel).paddingBlockStart,
                  x: node.getBoundingClientRect().x,
                };
              }),
            ).toEqual({ padding: '0px', x: 16 });
            const bar = back.locator('..');
            const originalTop = (await bar.boundingBox())!.y;
            expect(originalTop).toBe(0);
            expect(
              await shelf.evaluate((el) => {
                el.scrollTop = 72;
                return el.scrollTop;
              }),
            ).toBe(72);
            expect((await bar.boundingBox())!.y).toBe(originalTop);
            const expectReachableTab = async (
              list: Locator,
              choice: Locator,
            ) => {
              const before = await shelf.evaluate(
                (element) => element.scrollTop,
              );
              await list.evaluate((element) => {
                element.scrollLeft = 0;
              });
              await choice.evaluate((element) =>
                (element as HTMLElement).click(),
              );
              await expect
                .poll(() =>
                  choice.evaluate((element) => {
                    const rail = element.closest('[role="tablist"]')!;
                    const viewport = rail.getBoundingClientRect();
                    const box = element.getBoundingClientRect();
                    const text = document.createRange();
                    text.selectNodeContents(element);
                    const ink = text.getBoundingClientRect();
                    return {
                      active: element.getAttribute('aria-selected'),
                      scrollable: rail.scrollWidth > rail.clientWidth,
                      visible:
                        box.left >= viewport.left - 0.5 &&
                        box.right <= viewport.right + 0.5,
                      unclipped:
                        ink.left >= box.left - 0.5 &&
                        ink.right <= box.right + 0.5,
                    };
                  }),
                )
                .toEqual({
                  active: 'true',
                  scrollable: true,
                  visible: true,
                  unclipped: true,
                });
              expect(await shelf.evaluate((element) => element.scrollTop)).toBe(
                before,
              );
            };
            await shelf.evaluate((element) => {
              element.scrollTop = 0;
            });
            await expectReachableTab(
              filters,
              filters.getByRole('tab', { name: /^文档办公 / }),
            );
            // Keep both destination panes scrollable so clamping cannot hide a vertical reset.
            const scrollRange = await page.addStyleTag({
              content:
                '[data-allrice-vocational-catalog] [role="tabpanel"] { min-block-size: 1200px; }',
            });
            try {
              expect(
                await shelf.evaluate((element) => {
                  element.scrollTop = 300;
                  return element.scrollTop;
                }),
              ).toBe(300);
              await expectReachableTab(
                filters,
                filters.getByRole('tab').last(),
              );
            } finally {
              await scrollRange.evaluate((element) => element.remove());
              await shelf.evaluate((element) => {
                element.scrollTop = 0;
              });
            }
            const extras = [
              {
                employeeInstanceId: uuid(90),
                displayName: '桌面与移动兼容性验证员工',
              },
              {
                employeeInstanceId: uuid(91),
                displayName: '负责文档整理和项目协作的员工',
              },
            ];
            const updateDirectory = (change: object) =>
              page.evaluate((detail) => {
                window.dispatchEvent(
                  new CustomEvent('fixture-vocational-directory-update', {
                    detail,
                  }),
                );
              }, change);
            try {
              for (const hired of extras) {
                mcpFixture.addEmployee(hired);
                await updateDirectory({ hired });
              }
              await expectReachableTab(
                tabs,
                tabs.getByRole('tab', { name: /^员工启停 4/ }),
              );
              expect(await employeeTabs.getByRole('tab').count()).toBe(4);
              for (const employee of extras) {
                await expectReachableTab(
                  employeeTabs,
                  employeeTabs.getByRole('tab', {
                    name: new RegExp('^' + employee.displayName + ' '),
                  }),
                );
              }
              await page.screenshot({
                path: join(out, 'vocational-scrollable-employee-tabs-390.png'),
                animations: 'disabled',
              });
            } finally {
              await back.click();
              await shelf.waitFor({ state: 'hidden' });
              for (const { employeeInstanceId } of extras) {
                mcpFixture.removeEmployeeFromDirectory(employeeInstanceId);
                await updateDirectory({
                  removedEmployeeId: employeeInstanceId,
                });
              }
            }
          } finally {
            await page.setViewportSize(desktopViewport);
          }
          await stale();
          const expiredStarted = Promise.withResolvers<void>();
          const expiredReply = Promise.withResolvers<void>();
          const catalogRoute = '**/vocational-skills?*';
          const skeleton = shelf.getByRole('status', {
            name: '正在读取职业技能',
          });
          await page.route(catalogRoute, async (route) => {
            expect(route.request().method()).toBe('GET');
            expect(
              route.request().headers()['x-allrice-expected-session-id'],
            ).toBe(uuid(8));
            expiredStarted.resolve();
            await expiredReply.promise;
            await route.fallback();
          });
          try {
            await openCatalog(page);
            await awaitBrowserGate(
              expiredStarted.promise,
              'the expired catalog GET',
            );
            await skeleton.waitFor();
            await capture(page, shelf, out, 'vocational-reopen-skeleton', {
              columns: 3,
              verify: async () => {
                expect(await shelf.getByRole('article').count()).toBe(0);
                const shapes = skeleton.locator(
                  '[data-slot="workbench-capability-grid"] > *',
                );
                expect(await shapes.count()).toBe(3);
                expect(
                  await shapes
                    .first()
                    .locator('span span')
                    .first()
                    .evaluate((bar) => getComputedStyle(bar).animationName),
                ).toBe('none');
              },
            });
            expiredReply.resolve();
            await card('Office 文档处理').waitFor();
            await shelf
              .getByRole('button', { name: '返回聊天', exact: true })
              .click();
            await shelf.waitFor({ state: 'hidden' });
          } finally {
            expiredReply.resolve();
            await page.unroute(catalogRoute);
          }

          // Simulate login loss on a fresh reopen. The independent HEAD
          // must run even when no catalog refresh is due.
          const revoked = Promise.withResolvers<void>();
          const started = Promise.withResolvers<void>();
          await page.route(catalogRoute, async (route) => {
            expect(route.request().method()).toBe('HEAD');
            started.resolve();
            await revoked.promise;
            await route.fulfill({ status: 401, json: {} });
          });
          try {
            await openCatalog(page);
            await awaitBrowserGate(
              started.promise,
              'the revoked catalog refresh',
            );
            await skeleton.waitFor();
            expect(await shelf.getByRole('article').count()).toBe(0);
          } finally {
            revoked.resolve();
          }
          await shelf
            .getByText('当前账号或员工的面板权限已变化。', { exact: true })
            .waitFor();
          expect(await shelf.getByRole('article').count()).toBe(0);
          expect(
            await shelf
              .getByRole('button', { name: '重试', exact: true })
              .count(),
          ).toBe(0);
          expect(errors).toEqual([]);
          await writeFile(
            join(out, 'identity.json'),
            JSON.stringify(
              {
                head: execFileSync('git', ['rev-parse', 'HEAD'], {
                  encoding: 'utf8',
                }).trim(),
                browser: browser.version(),
                nativeVersion: host.dshVersion,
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
