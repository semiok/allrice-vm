import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  brandMediaModule,
  materialsSciencePackRelease,
  OfficialSkillViewSchema,
  type MeIndustryPacksResponse,
} from '@allrice/contracts';
import { subagentPlugin } from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { chromium, type Locator, type Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import {
  skillTestConfirmed,
  skillTestId,
  skillTestPreview,
} from '../../../apps/web/test/employee-skills-host-data';
import {
  vocationalIconPalettes,
  type VocationalPalette,
} from '../src/vocational-skill-icons/palettes';
import { createBrowserArtifacts } from './browser-artifacts';
import { installVocationalMcpFixture } from './fixtures/vocational-mcp-browser';
import designV1 from './fixtures/vocational-icon-design-v1.json';
import { startInstalledProfile } from './installed-profile';
import { routeManagedAccountEntry } from './managed-account-boot.fixture';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const iconSlot = '[data-slot="vocational-skill-icon"]';
const employee = { id: skillTestId(410), name: '产品策划' };
const customSkills = [
  { title: '合同风险审查', glyph: 'contract-review' },
  { title: '小红书爆文分析', glyph: 'viral-trend' },
  { title: '招聘简历筛选', glyph: 'resume-screening' },
] as const;

const officialSkillMetadata = OfficialSkillViewSchema.omit({
  revision: true,
  state: true,
  enabledEmployeeIds: true,
}).strip();

function industryMembers() {
  const { catalog } = materialsSciencePackRelease;
  return [
    ...catalog.software.map(
      ({ id, name, version }) =>
        [`software:${id}`, `${name} ${version}`] as const,
    ),
    ...catalog.datasets.map(({ id, name }) => [`dataset:${id}`, name] as const),
    ...catalog.models.map(
      ({ id, name, version }) => [`model:${id}`, `${name} ${version}`] as const,
    ),
    ...catalog.skills.map(({ id, title }) => [`skill:${id}`, title] as const),
    ...catalog.qualityRules.map(
      ({ id, name }) => [`rule:${id}`, name] as const,
    ),
    ...catalog.examples.map(
      ({ id, title }) => [`example:${id}`, title] as const,
    ),
  ];
}

async function officialCatalog() {
  return (
    await Promise.all(
      ['catalog', 'managed-catalog'].map(async (name) => {
        const source = new URL(
          `../../../skills/vocational/${name}.json`,
          import.meta.url,
        );
        const input = JSON.parse(await readFile(source, 'utf8')) as {
          skills: unknown[];
        };
        return input.skills.map((entry) => {
          const skill = officialSkillMetadata.parse(entry);
          return {
            ...skill,
            revision: 1,
            state:
              skill.tier === 'builtin'
                ? 'builtin'
                : skill.tier === 'preinstalled'
                  ? 'installed'
                  : 'uninstalled',
            enabledEmployeeIds: skill.tier === 'builtin' ? [employee.id] : [],
          };
        });
      }),
    )
  ).flat();
}

async function installDirectoryFixture(
  page: Page,
  host: Awaited<ReturnType<typeof startInstalledProfile>>,
) {
  const native = await vi.waitFor(
    async () =>
      JSON.parse(
        await readFile(
          join(host.root, 'fixture-plugin/authored-skill.json'),
          'utf8',
        ),
      ) as {
        nativeSessionId: string;
        nativeWorkspaceId: string;
      },
    { timeout: 15_000 },
  );
  const target = {
    ...native,
    organizationId: skillTestId(411),
    personId: skillTestId(412),
    workspaceId: skillTestId(413),
    employeeInstanceId: employee.id,
    threadId: skillTestId(414),
    vmId: skillTestId(415),
  };
  const loginSessionId = skillTestId(416);
  await page.addInitScript(
    ({ target, loginSessionId, accountId, employee }) => {
      window.__a6Sockets = [];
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
            id: employee.id,
            instanceId: employee.id,
            employeeId: employee.id,
            versions: [],
            isDefault: true,
            currentVersion: {
              id: employee.id,
              manifest: { name: employee.name },
            },
          },
        ],
        sessions: [
          {
            id: target.threadId,
            title: '职业技能图标验收',
            ownerId: target.personId,
            employeeAssignmentId: employee.id,
            employeeVersionId: employee.id,
            visibility: 'private',
            archivedAt: null,
            updatedAt: '2026-12-26T00:00:00Z',
          },
        ],
      };
      const directory = {
        workspace,
        roots: [{ target, signal: lifetime.signal }],
      } as NonNullable<ReturnType<Window['__a6Admission']['getDirectory']>>;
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
        subscribeDirectory: () => () => {},
        queryReadAuthority: () => lifetime.signal,
        brandMediaReadAuthority: () => lifetime.signal,
        async openThread() {
          throw Error('The fixture has one open native Session');
        },
      };
    },
    { target, loginSessionId, accountId: skillTestId(417), employee },
  );
  const official = await officialCatalog();
  const seed = skillTestConfirmed(
    skillTestPreview({
      instanceId: employee.id,
      workspaceId: target.workspaceId,
      single: true,
    }),
    skillTestId(421),
  ).skill;
  const library = customSkills.map(({ title }, index) => ({
    ...seed,
    id: skillTestId(430 + index),
    name: `custom-${index}`,
    description: '归拢旧事与来龙去脉。',
    card: { title },
    bindings: [],
  }));
  const employeeCatalog = {
    instanceId: employee.id,
    canInstall: true,
    personalSkills: [],
    platformSkills: [],
  };
  await page.route(
    '**/api/v1/d-entry/panels/*/vocational-skills?*',
    (route) => {
      if (route.request().method() === 'HEAD')
        return route.fulfill({ status: 204 });
      if (
        new URL(route.request().url()).searchParams.get('projection') ===
        'invocable'
      )
        return route.fulfill({ json: [] });
      return route.fulfill({
        json: { employee: employeeCatalog, library, official },
      });
    },
  );
  await page.route('**/api/v1/d-entry/panels/*/subagent-plugin?*', (route) =>
    route.fulfill({
      json: { installed: false, revision: 1, enabledEmployeeIds: [] },
    }),
  );
  await page.route('**/api/v1/employee-instances/*/skills?*', (route) =>
    route.fulfill({ json: employeeCatalog }),
  );
  await page.route('**/api/v1/employee-instances/*/modules?*', (route) => {
    const entry = {
      descriptor: brandMediaModule,
      binding: null,
      available: true,
      enabled: false,
    };
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({
      json:
        query.get('view') === 'vocational'
          ? {
              bindings: query
                .getAll('employeeId')
                .map((instanceId) => ({ instanceId, entry })),
            }
          : { modules: [entry] },
    });
  });
  await page.route('**/api/v1/me/native-task-queue?*', (route) =>
    route.fulfill({
      json: {
        tasks: [],
        activeLimit: 4,
        nextCursor: null,
        continuationIdle: true,
      },
    }),
  );
  const release = materialsSciencePackRelease;
  await page.route('**/api/v1/me/industry-packs?*', (route) =>
    route.fulfill({
      json: {
        organizationId: target.organizationId,
        workspaceId: target.workspaceId,
        viewerId: target.personId,
        packs: [
          {
            packId: release.packId,
            displayName: release.displayName,
            shortName: release.shortName,
            description: release.description,
            contentVersion: release.contentVersion,
            contractVersion: release.contractVersion,
            catalog: release.catalog,
            releaseDigest: release.releaseDigest,
            memoryTierMiB: release.defaultMemoryTierMiB,
            volumes: [...release.volumes],
            revision: 1,
            volumeHealth: 'mounted',
            canManage: true,
            employees: [
              {
                instanceId: employee.id,
                enabled: true,
                optedOut: false,
                bindingRevision: null,
                revokedAt: null,
              },
            ],
          },
        ],
      } satisfies MeIndustryPacksResponse,
    }),
  );
  const mcp = await installVocationalMcpFixture(
    page,
    { ...target, origin: host.origin, loginSessionId },
    [{ employeeInstanceId: employee.id, displayName: employee.name }],
  );
  mcp.requireFeishuReauthorization();
  await routeManagedAccountEntry(page, host.origin);
  return official.length + library.length;
}

function rgb(hex: string) {
  const channels = [1, 3, 5].map((index) =>
    Number.parseInt(hex.slice(index, index + 2), 16),
  );
  return `rgb(${channels.join(', ')})`;
}

async function expectIcon(scope: Locator, glyph: string, size: number) {
  const icon = scope.locator(iconSlot);
  await expect.poll(() => icon.getAttribute('data-glyph')).toBe(glyph);
  expect(await icon.getAttribute('aria-hidden')).toBe('true');
  expect(await icon.getAttribute('focusable')).toBe('false');
  expect(
    await icon.locator('image, use, foreignObject, script, [href]').count(),
  ).toBe(0);
  const bounds = await icon.boundingBox();
  expect(bounds?.width).toBeCloseTo(size, 1);
  expect(bounds?.height).toBeCloseTo(size, 1);
  return icon;
}

async function captureThemes(
  page: Page,
  icon: Locator,
  output: string,
  name: string,
  lightEdge = '0',
) {
  const palette = (await icon.getAttribute(
    'data-palette',
  )) as VocationalPalette;
  const identity = await icon.getAttribute('data-glyph');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((mode) => window.__a6Observed!.setTheme(mode), theme);
      await expect
        .poll(() =>
          icon
            .locator('rect')
            .first()
            .evaluate((node) => getComputedStyle(node).fill),
        )
        .toBe(rgb(vocationalIconPalettes[palette][theme].bg));
      expect(
        await icon
          .locator('rect')
          .nth(1)
          .evaluate((node) => {
            const style = getComputedStyle(node);
            return [style.stroke, style.strokeOpacity];
          }),
      ).toEqual([
        rgb(vocationalIconPalettes[palette][theme].fg),
        theme === 'dark' ? '0.13' : lightEdge,
      ]);
      expect(await icon.getAttribute('data-glyph')).toBe(identity);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.mouse.move(0, 0);
      if (output)
        await page.screenshot({
          path: join(output, `${name}-${width}-${theme}.png`),
          animations: 'disabled',
          caret: 'hide',
        });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function openDetails(page: Page, card: Locator, title: string) {
  const launcher = card.getByRole('button', {
    name: `查看${title}详情`,
    exact: true,
  });
  await launcher.click();
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  await dialog.waitFor();
  return { dialog, launcher };
}

suite('AllRice Skill Icons on the installed DSH workbench', () => {
  it(
    'renders four catalogs, custom skills and member icons through live theme switches',
    { timeout: 120_000 },
    async () => {
      const evidence = process.env.ALLRICE_RUN_VOCATIONAL_EVIDENCE;
      const output = evidence
        ? await createBrowserArtifacts(
            join(process.env.HOME!, '..', 'evidence', evidence),
          )
        : '';
      if (output)
        console.info('AllRice Icon Engine Chromium evidence:', output);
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
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        try {
          const login = await browser.newPage();
          await login.goto(host.authUrl);
          const proceed = login.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          if (await proceed.isVisible()) await proceed.click();
          const page = await browser.newPage({
            storageState: await login.context().storageState(),
            viewport: { width: 1440, height: 900 },
            deviceScaleFactor: 1,
            reducedMotion: 'reduce',
          });
          page.setDefaultTimeout(7_000);
          await login.close();
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          const count = await installDirectoryFixture(page, host);
          await page.goto(host.origin);
          await page.waitForFunction(() => !!window.__a6Observed);
          expect(
            await page.evaluate(
              async () => (await window.__a6Runtime.started).state,
            ),
          ).toBe('ready');
          await page
            .getByRole('button', { name: '职业技能', exact: true })
            .click();
          const catalog = page.getByRole('region', {
            name: '职业技能',
            exact: true,
          });
          const art = (name: string | RegExp) =>
            catalog.getByRole('article', {
              name,
              exact: typeof name === 'string',
            });
          const tab = (name: string) =>
            catalog.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
          const office = art('Office 文档处理');
          await expect
            .poll(() => catalog.getByRole('article').count())
            .toBe(count);
          await captureThemes(
            page,
            await expectIcon(office, 'office', 36),
            output,
            'skills',
          );
          const { dialog: officeDetails, launcher } = await openDetails(
            page,
            office,
            'Office 文档处理',
          );
          await captureThemes(
            page,
            await expectIcon(officeDetails, 'office', 40),
            output,
            'skill-detail',
          );
          await page.keyboard.press('Escape');
          await officeDetails.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              launcher.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);

          await tab('我的添加');
          for (const { title, glyph } of customSkills)
            await expectIcon(art(title), glyph, 36);
          await captureThemes(
            page,
            art(customSkills[0].title).locator(iconSlot),
            output,
            'custom-skills',
          );
          const { dialog: customDetails } = await openDetails(
            page,
            art(customSkills[0].title),
            customSkills[0].title,
          );
          await expectIcon(customDetails, customSkills[0].glyph, 40);
          await customDetails
            .getByRole('button', { name: '关闭', exact: true })
            .click();

          await tab('应用插件');
          await expectIcon(art(teamTaskPlugin.name), 'agent-team', 36);
          await expectIcon(art(subagentPlugin.name), 'subagent', 36);
          const brand = art(brandMediaModule.displayName);
          await captureThemes(
            page,
            await expectIcon(brand, 'allrice.brand-media', 36),
            output,
            'plugins',
          );
          for (const [title, glyph] of [
            [brandMediaModule.displayName, 'allrice.brand-media'],
            [teamTaskPlugin.name, 'agent-team'],
            [subagentPlugin.name, 'subagent'],
          ] as const) {
            const { dialog } = await openDetails(page, art(title), title);
            const icon = await expectIcon(dialog, glyph, 40);
            if (glyph === 'allrice.brand-media')
              await captureThemes(page, icon, output, 'plugin-detail');
            await dialog
              .getByRole('button', { name: '关闭', exact: true })
              .click();
          }

          await tab('MCP 服务');
          const feishu = art('飞书');
          await expectIcon(art('Notion'), 'notion', 36);
          await expectIcon(art('GitHub'), 'github', 36);
          await expectIcon(art('Linear'), 'linear', 36);
          await expectIcon(art('Google 邮箱'), 'gmail', 36);
          await captureThemes(
            page,
            await expectIcon(feishu, 'feishu', 36),
            output,
            'mcp',
          );
          await feishu
            .getByRole('button', { name: '重新授权', exact: true })
            .click();
          const binding = page.getByRole('dialog', {
            name: '飞书',
            exact: true,
          });
          await binding
            .getByRole('button', { name: '重新授权', exact: true })
            .waitFor();
          await captureThemes(
            page,
            await expectIcon(binding, 'feishu', 40),
            output,
            'mcp-binding',
          );
          await binding
            .getByRole('button', { name: '关闭', exact: true })
            .click();

          await tab('行业能力');
          await expectIcon(
            catalog.getByRole('tab', { name: /^材料科研/ }),
            'allrice.materials-science',
            24,
          );
          const pack = catalog.getByRole('region', {
            name: materialsSciencePackRelease.displayName,
            exact: true,
          });
          const packIcon = await expectIcon(
            pack,
            'allrice.materials-science',
            40,
          );
          const expectedMembers = industryMembers();
          const cards = catalog.getByRole('article');
          await expect.poll(() => cards.count()).toBe(expectedMembers.length);
          const members = await cards.evaluateAll(
            (rows, selector) =>
              rows.map((row) => {
                const icon = row.querySelector(selector);
                return {
                  title: row.getAttribute('aria-label'),
                  glyph: icon?.getAttribute('data-glyph'),
                  palette: icon?.getAttribute('data-palette'),
                  example: icon?.hasAttribute('data-example'),
                  width: icon?.getBoundingClientRect().width,
                  icons: row.querySelectorAll(selector).length,
                };
              }),
            iconSlot,
          );
          expect(members.map(({ title }) => title).sort()).toEqual(
            expectedMembers.map(([, title]) => title).sort(),
          );
          expect(
            members.every(
              ({ glyph, width, icons }) => glyph && width === 36 && icons === 1,
            ),
          ).toBe(true);
          for (const [memberId, title] of expectedMembers) {
            const identity = `member:${materialsSciencePackRelease.packId}/${memberId}`;
            const approved =
              designV1.bindings[identity as keyof typeof designV1.bindings];
            const example = memberId.startsWith('example:');
            expect(members, title).toContainEqual(
              expect.objectContaining(
                approved
                  ? { title, glyph: approved[0], palette: approved[1], example }
                  : { title, example },
              ),
            );
          }
          await captureThemes(page, packIcon, output, 'industry', '0.2');
          const example = art(/^MAT01 · QE 硅原胞/);
          const exampleTitle = (await example.getAttribute('aria-label'))!;
          const exampleIcon = await expectIcon(example, 'example-mat01-qe', 36);
          expect(
            await exampleIcon
              .locator('path[d="M16.6 15.4 20.6 18l-4 2.5Z"]')
              .count(),
          ).toBe(1);
          const { dialog: memberDetails } = await openDetails(
            page,
            example,
            exampleTitle,
          );
          await captureThemes(
            page,
            await expectIcon(memberDetails, 'example-mat01-qe', 40),
            output,
            'industry-example',
          );
          await memberDetails
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          expect(errors).toEqual([]);

          if (output)
            await writeFile(
              join(output, 'identity.json'),
              JSON.stringify(
                {
                  head: execFileSync('git', ['rev-parse', 'HEAD'], {
                    encoding: 'utf8',
                  }).trim(),
                  browser: browser.version(),
                  nativeVersion: host.dshVersion,
                  platform: process.platform,
                  dpr: 1,
                  fixture:
                    'installed-profile, real account AppWebEntry, isolated directory HTTP fixtures',
                },
                null,
                2,
              ),
            );
        } finally {
          await browser.close();
        }
      } finally {
        await host.close();
      }
    },
  );
});
