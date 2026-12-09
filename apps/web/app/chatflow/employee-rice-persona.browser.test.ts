/** Real tenant/sidebar/detail/form, synthetic shared HTTP contracts, no Run. */
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AutomationCatalogQuerySchema,
  AutomationCatalogSchema,
  BridgeDeviceSchema,
  EmployeeDetailsSchema,
  EmployeeInstanceProfileSchema,
  EmployeeInstanceSchema,
  EmployeeSkillCatalogSchema,
  EmployeeMemoryListQuerySchema,
  EmployeeMemoryListSchema,
  PersonalSceneSkillCatalogSchema,
  UpdateEmployeeInstanceInputSchema,
  UserMonthlyQuotaSchema,
  WorkspaceReadinessSchema,
  brandMediaModule,
  defaultUserPreferences,
  defaultWorkAutomation,
  employeeColorPalette,
  workspaceCapabilityIds,
  type EmployeeInstance,
} from '@allrice/contracts';
import type {
  Browser,
  Locator,
} from '../../../worker/node_modules/playwright-core/index.js';
import { employeeDetailsFixture } from '../../test/employee-details-fixture';
import {
  classicScrollbarLaunchOptions,
  measureFixedDialog,
} from '../../test/fixed-dialog-geometry';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const now = '2026-11-05T00:00:00.000Z';
const json = (value: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(value),
});
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

suite('U1 Rice full persona from the real employee entry', () => {
  let browser: Browser, server: Server, origin: string;
  const evidence = resolve('.local/met249-u1-rice-persona');
  const appearanceEvidence = resolve('.local/met249-a15-evidence');
  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const result = await build({
      entryPoints: ['apps/web/test/employee-rice-persona-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/rice-persona-fixture',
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
      const asset = assets.get(new URL(req.url!, 'http://localhost').pathname);
      res.setHeader(
        'Content-Type',
        asset
          ? req.url!.endsWith('.css')
            ? 'text/css'
            : 'text/javascript'
          : 'text/html',
      );
      res.end(
        asset ??
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/employee-rice-persona-page.css"><div id="root"></div><script type="module" src="/employee-rice-persona-page.js"></script>',
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { chromium } = createRequire(
      new URL('../../../worker/package.json', import.meta.url),
    )('playwright-core');
    browser = await chromium.launch({
      ...classicScrollbarLaunchOptions,
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
    await mkdir(evidence, { recursive: true });
    await mkdir(appearanceEvidence, { recursive: true });
    console.info(`Rice persona evidence: ${evidence}`);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 30_000);

  async function fixture(
    options: {
      width?: number;
      dark?: boolean;
      entry?: 'default' | 'assignment';
      fields?: 'full' | 'missing' | 'style' | 'visible-only';
      maintain?: boolean;
      appearance?: EmployeeInstance['profile']['appearance'];
    } = {},
  ) {
    const width = options.width ?? 1440;
    const preferences = {
      ...defaultUserPreferences,
      appearance: options.dark ? ('dark' as const) : ('light' as const),
    };
    const bases = [7, 17].map((n) => {
      const detail = employeeDetailsFixture();
      detail.profile.instanceId = id(n);
      detail.profile.kind = n === 7 ? 'general' : 'custom';
      detail.profile.name = n === 7 ? 'Rice' : '流程哥';
      detail.profile.source =
        n === 7
          ? detail.profile.source
          : {
              kind: 'tenant_version',
              employeeVersionId: id(n + 1),
            };
      detail.profile.isDefaultRice = n === 7;
      detail.profile.canMaintainPersonal = options.maintain !== false;
      detail.profile.editableFields =
        options.fields === 'missing'
          ? undefined
          : options.fields === 'style'
            ? ['expressionStyle']
            : options.fields === 'visible-only'
              ? [
                  'name',
                  'appearance',
                  'mission',
                  'workStyle',
                  'expressionStyle',
                ]
              : EmployeeInstanceProfileSchema.keyof().options;
      // Synthetic inherited image: the UI still uses its approved initials
      // preview, but a color edit must not rewrite the persisted avatar kind.
      detail.profile.appearance = {
        avatarType: 'image',
        avatarValue: '/synthetic-avatar.png',
        accentColor: 'violet',
      };
      detail.content.instanceId = id(n);
      detail.content.employeeId = id(n + 2);
      return detail;
    });
    const instances = bases.map((detail, i) =>
      EmployeeInstanceSchema.parse({
        id: detail.profile.instanceId,
        assignmentId: id((i === 0 ? 7 : 17) + 100),
        organizationId: id(3),
        workspaceId: id(4),
        ownerId: id(5),
        kind: detail.profile.kind,
        revision: detail.profile.revision,
        profile: {
          description: '保留未由表单修改的个人简介',
          role: '保留未由表单修改的个人角色',
          expressionStyle: 'concise',
          ...(options.appearance ? { appearance: options.appearance } : {}),
        },
        source: detail.profile.source,
        creationSource: detail.profile.source,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      }),
    );
    const rawGate = gate(),
      rawSent = gate(),
      writeGate = gate();
    const state = {
      instances,
      rawGate: null as Promise<void> | null,
      writeGate: null as Promise<void> | null,
      saveStatus: 200,
      rawStatus: 200,
      rawOverride: null as Partial<EmployeeInstance> | null,
      receiptOverride: null as Partial<EmployeeInstance> | null,
      writes: [] as Array<{
        instanceId: string;
        body: ReturnType<typeof UpdateEmployeeInstanceInputSchema.parse>;
      }>,
      rawReads: [] as string[],
      instanceReads: [] as string[],
      nextInstanceReadIsEditor: false,
      errors: [] as string[],
      unexpected: [] as string[],
    };
    const resolved = (target: string) => {
      const index = instances.findIndex((item) => item.id === target);
      if (index < 0) throw Error('Unknown synthetic employee target');
      const detail = structuredClone(bases[index]!);
      const instance = instances[index]!;
      const inheritedAppearance = detail.profile.appearance;
      if (inheritedAppearance === undefined)
        throw Error(
          'Synthetic employee defaults require a complete appearance',
        );
      const accentColor =
        instance.profile.appearance?.accentColor ??
        inheritedAppearance.accentColor;
      detail.profile = {
        ...detail.profile,
        revision: instance.revision,
        name: instance.profile.name ?? detail.profile.name,
        description: instance.profile.description ?? detail.profile.description,
        appearance: {
          avatarType:
            instance.profile.appearance?.avatarType ??
            inheritedAppearance.avatarType,
          avatarValue:
            instance.profile.appearance?.avatarValue ??
            inheritedAppearance.avatarValue,
          ...(accentColor === undefined ? {} : { accentColor }),
        },
        expressionStyle: instance.profile.expressionStyle,
        personalFields: EmployeeInstanceProfileSchema.keyof().options.filter(
          (field) => field in instance.profile,
        ),
        identity: {
          ...detail.profile.identity,
          role: instance.profile.role ?? detail.profile.identity.role,
          mission: instance.profile.mission ?? detail.profile.identity.mission,
          workStyle:
            instance.profile.workStyle ?? detail.profile.identity.workStyle,
        },
      };
      return EmployeeDetailsSchema.parse(detail);
    };
    const page = await browser.newPage({
      viewport: { width, height: width < 600 ? 844 : 1000 },
      isMobile: width < 600,
      hasTouch: width < 600,
      colorScheme: options.dark ? 'dark' : 'light',
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(8000);
    page.on('pageerror', (error) => state.errors.push(error.message));
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request(),
        url = new URL(request.url()),
        path = url.pathname;
      const target = path.split('/')[4];
      if (request.method() === 'GET' && path === '/api/v1/employee-instances') {
        expect([...url.searchParams.keys()].sort()).toEqual([
          'view',
          'workspaceId',
        ]);
        expect(url.searchParams.get('view')).toBe('history');
        expect(url.searchParams.get('workspaceId')).toBe(id(4));
        expect(request.headers()['x-allrice-workspace-id']).toBe(id(4));
        return route.fulfill(
          json({
            instances: EmployeeInstanceSchema.array().parse(instances),
            nextBeforeId: null,
          }),
        );
      }
      if (request.method() === 'GET' && path.endsWith('/content'))
        return route.fulfill(json(resolved(target!)));
      const moduleCatalog = path.match(
        /^\/api\/v1\/employee-instances\/([^/]+)\/modules$/,
      );
      if (moduleCatalog && request.method() === 'GET') {
        const instance = instances.find((item) => item.id === moduleCatalog[1]);
        expect(instance).toBeDefined();
        expect(instance!.organizationId).toBe(id(3));
        expect(instance!.workspaceId).toBe(id(4));
        expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
        expect(url.searchParams.get('workspaceId')).toBe(instance!.workspaceId);
        expect(request.headers()['x-allrice-workspace-id']).toBe(
          instance!.workspaceId,
        );
        expect(request.headers()['x-allrice-organization-id']).toBe(
          instance!.organizationId,
        );
        return route.fulfill(
          json({
            modules: [
              {
                descriptor: brandMediaModule,
                binding: null,
                available: true,
                enabled: false,
              },
            ],
          }),
        );
      }
      if (
        path.startsWith('/api/v1/employee-instances/') &&
        instances.some(
          (item) => path === `/api/v1/employee-instances/${item.id}`,
        )
      ) {
        const index = instances.findIndex((item) => item.id === target);
        if (request.method() === 'GET') {
          state.instanceReads.push(target!);
          const editorRead = state.nextInstanceReadIsEditor;
          state.nextInstanceReadIsEditor = false;
          if (editorRead) state.rawReads.push(target!);
          const heldRaw = editorRead && target === id(7) && state.rawGate;
          if (heldRaw) await heldRaw;
          if (editorRead && state.rawStatus !== 200)
            return route.fulfill(
              json({ error: { message: 'No access' } }, state.rawStatus),
            );
          await route.fulfill(
            json({
              instance: {
                ...instances[index]!,
                ...(editorRead ? state.rawOverride : undefined),
              },
            }),
          );
          if (heldRaw) rawSent.release();
          return;
        }
        if (request.method() === 'PATCH') {
          const body = UpdateEmployeeInstanceInputSchema.parse(
            request.postDataJSON(),
          );
          state.writes.push({ instanceId: target!, body });
          if (!('profile' in body))
            return route.fulfill(json({ error: 'reset_not_allowed' }, 400));
          if (state.writeGate) await state.writeGate;
          if (state.saveStatus !== 200)
            return route.fulfill(
              json({ error: { message: '保存暂时失败。' } }, state.saveStatus),
            );
          const before = instances[index]!;
          instances[index] = EmployeeInstanceSchema.parse({
            ...before,
            revision: before.revision + 1,
            profile:
              before.kind === 'general'
                ? {
                    ...before.profile,
                    ...body.profile,
                    ...(body.profile.appearance === undefined
                      ? {}
                      : {
                          appearance: {
                            ...before.profile.appearance,
                            ...body.profile.appearance,
                          },
                        }),
                  }
                : body.profile,
          });
          return route.fulfill(
            json({
              instance: { ...instances[index]!, ...state.receiptOverride },
            }),
          );
        }
      }
      const skillCatalog = path.match(
        /^\/api\/v1\/employee-instances\/([^/]+)\/skills$/,
      );
      if (skillCatalog && request.method() === 'GET') {
        const instance = instances.find((item) => item.id === skillCatalog[1]);
        expect(instance).toBeDefined();
        expect(instance!.ownerId).toBe(id(5));
        expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
        expect(url.searchParams.get('workspaceId')).toBe(id(4));
        expect(request.headers()['x-allrice-workspace-id']).toBe(id(4));
        return route.fulfill(
          json(
            EmployeeSkillCatalogSchema.parse({
              instanceId: instance!.id,
              canInstall: true,
              platformSkills: [],
              personalSkills: [],
            }),
          ),
        );
      }
      if (request.method() === 'GET' && path.endsWith('/scene-skills'))
        return route.fulfill(
          json(
            PersonalSceneSkillCatalogSchema.parse({
              instanceId: target,
              revision: 0,
              skills: [],
            }),
          ),
        );
      if (request.method() === 'GET' && path === '/api/v1/memories/manage') {
        const query = EmployeeMemoryListQuerySchema.parse(
          Object.fromEntries(url.searchParams),
        );
        const instance = instances.find((item) => item.id === query.instanceId);
        expect(instance).toBeDefined();
        expect(instance!.ownerId).toBe(id(5));
        expect(instance!.workspaceId).toBe(id(4));
        expect(query.workspaceId).toBe(id(4));
        expect(request.headers()['x-allrice-workspace-id']).toBe(id(4));
        return route.fulfill(
          json(
            EmployeeMemoryListSchema.parse({
              schemaVersion: 2,
              workspaceId: id(4),
              instanceId: instance!.id,
              counts: { active: 0, pending: 0, maxActive: 100 },
              active: [],
              pending: [],
            }),
          ),
        );
      }
      if (path === '/api/v1/workspace')
        return route.fulfill(
          json({
            workspace: {
              organizationId: id(3),
              workspaceId: id(4),
              viewerId: id(5),
              loginSessionId: id(5),
              preferences,
              canAdminister: false,
              sessions: [],
              sessionModels: [],
              employeeProfiles: bases.map((detail, index) => ({
                assignmentId: instances[index]!.assignmentId,
                employeeId: detail.content.employeeId,
                name: detail.profile.name,
                description: detail.profile.description,
                appearance: detail.profile.appearance,
                identity: detail.profile.identity,
                skills: [],
                model: {
                  harness: 'dsh',
                  provider: 'codex',
                  model: 'gpt-6.1-sol',
                  reasoningEffort: 'max',
                },
              })),
              employees: bases.map((detail, index) => ({
                id: instances[index]!.assignmentId,
                instanceId: instances[index]!.id,
                employeeId: detail.content.employeeId,
                employeeKey:
                  index === 0 ? 'default-assistant' : 'synthetic-personal',
                isDefault: index === 0,
                versions: [],
                instances: [instances[index]!],
                currentVersion: {
                  id: detail.profile.source.employeeVersionId,
                  manifest: {
                    schemaVersion: 2,
                    key:
                      index === 0 ? 'default-assistant' : 'synthetic-personal',
                    isDefaultRice: index === 0,
                    name: detail.profile.name,
                    description: detail.profile.description,
                    appearance: detail.profile.appearance,
                    runtimePolicy: { harness: 'dsh', provider: 'codex' },
                  },
                },
              })),
            },
          }),
        );
      if (path === '/api/v1/saas/capabilities')
        return route.fulfill(
          json({
            capabilities: {
              schemaVersion: 1,
              roles: ['member'],
              surfaces: ['chatflow'],
              actions: [],
              features: { chatFlowV3: true, nativeHarnessEvents: true },
            },
          }),
        );
      if (path === '/api/v1/auth/session' && request.method() === 'GET')
        return route.fulfill(
          json({
            context: {
              sessionId: id(5),
              organizationId: id(3),
              actor: { type: 'user', id: id(5) },
            },
          }),
        );
      if (path === '/api/v1/me/preferences')
        return route.fulfill(json({ viewerId: id(5), preferences }));
      if (path === '/api/v1/sessions' && request.method() === 'GET')
        return route.fulfill(
          json({
            sessions: [],
            nextCursor: null,
            ...(!url.searchParams.has('employeeAssignmentId') &&
            !url.searchParams.has('employeeInstanceId')
              ? { employeeGroups: [] }
              : {}),
          }),
        );
      if (path === '/api/v1/me/work-automation')
        return route.fulfill(
          json({
            workspaceId: id(4),
            revision: 0,
            settings: defaultWorkAutomation,
            editable: true,
          }),
        );
      if (path === '/api/v1/connections')
        return route.fulfill(
          json({
            scope: {
              sessionId: id(5),
              viewerId: id(5),
              organizationId: id(3),
              workspaceId: id(4),
            },
            connections: [],
          }),
        );
      // The real workbench reads these projections even when no session exists.
      // Keep their member/workspace scope and shared response contracts; other
      // methods, targets and unknown APIs still reach the unexpected gate.
      if (
        request.method() === 'GET' &&
        url.searchParams.get('workspaceId') === id(4)
      ) {
        if (path === '/api/v1/workspace/monthly-quota')
          return route.fulfill(
            json(
              UserMonthlyQuotaSchema.parse({
                organizationId: id(3),
                workspaceId: id(4),
                userId: id(5),
                displayName: 'Synthetic member',
                monthlyTokenLimit: 5000000,
                usedTokens: 2824029,
                remainingTokens: 2175971,
                remainingPercent: 43.51942,
                unknownUsageRuns: 0,
                periodStart: now,
                resetsAt: now,
                observedAt: now,
              }),
            ),
          );
        if (path === '/api/v1/workspace/readiness')
          return route.fulfill(
            json(
              WorkspaceReadinessSchema.parse({
                schemaVersion: 1,
                organizationId: id(3),
                workspaceId: id(4),
                viewerId: id(5),
                sessionId: url.searchParams.get('sessionId'),
                employeeVersionId: bases[0]!.profile.source.employeeVersionId,
                observedAt: now,
                basis: 'next_task',
                canAdminister: false,
                capabilities: workspaceCapabilityIds.map((capability) => ({
                  id: capability,
                  state:
                    capability === 'report'
                      ? 'ready'
                      : capability === 'local_files'
                        ? 'needs_configuration'
                        : 'not_released',
                  reason:
                    capability === 'report'
                      ? 'ready'
                      : capability === 'local_files'
                        ? 'bridge_missing'
                        : 'release_disabled',
                  action:
                    capability === 'report'
                      ? 'compose'
                      : capability === 'local_files'
                        ? 'bridge'
                        : 'guide',
                  target: capability === 'local_files' ? 'local' : 'cloud',
                  responsibleRole: 'user',
                  releaseEnabled: ['report', 'local_files'].includes(
                    capability,
                  ),
                  authorization: 'normal_policy',
                })),
              }),
            ),
          );
        if (path === '/api/v1/bridge/devices')
          return route.fulfill(
            json({ devices: BridgeDeviceSchema.array().parse([]) }),
          );
        if (path === '/api/v1/scheduled-tasks') {
          AutomationCatalogQuerySchema.parse(
            Object.fromEntries(url.searchParams),
          );
          return route.fulfill(
            json(
              AutomationCatalogSchema.parse({ tasks: [], nextCursor: null }),
            ),
          );
        }
      }
      if (path === '/api/v1/workbench/updates')
        return route.fulfill(json({ fileIds: [] }));
      if (path === '/api/v1/workbench/files')
        return route.fulfill(
          json({
            files: [],
            quotableFileIds: [],
            truncated: false,
            options: { writable: false },
          }),
        );
      if (path.endsWith('/brand-content'))
        return route.fulfill(json({ error: 'not_available' }, 404));
      state.unexpected.push(`${request.method()} ${path}`);
      return route.fulfill(json({ error: 'fixture_unhandled' }, 404));
    });
    const query = new URLSearchParams();
    if (options.dark) query.set('theme', 'dark');
    // The existing URL selects employeeId; assignmentId and instanceId remain
    // distinct so a display projection cannot accidentally change authority.
    if (options.entry === 'assignment') query.set('employee', id(9));
    await page.goto(`${origin}/?${query}`);
    await page
      .getByRole('textbox', { name: '给 Rice 的消息', exact: true })
      .or(page.getByRole('region', { name: 'AI 员工空态', exact: true }))
      .first()
      .waitFor();
    const sidebar = async () => {
      const toggle = page.getByRole('button', {
        name: '展开侧边栏',
        exact: true,
      });
      if (await toggle.isVisible()) await toggle.click();
    };
    const openDetails = async (name = 'Rice') => {
      await sidebar();
      await page
        .getByRole('button', { name: `查看${name}详情`, exact: true })
        .click();
      const dialog = page.getByRole('dialog', {
        name: `${name}员工详情`,
        exact: true,
      });
      await dialog
        .getByRole('region', { name: '基础与人设', exact: true })
        .waitFor();
      return dialog;
    };
    const openEditor = async () => {
      state.nextInstanceReadIsEditor = true;
      await page.getByRole('button', { name: '编辑员工', exact: true }).click();
      const editor = page.getByRole('dialog', {
        name: '编辑人设',
        exact: true,
      });
      return editor;
    };
    const close = async () => {
      rawGate.release();
      writeGate.release();
      await page.close();
      expect(state.unexpected).toEqual([]);
      expect(state.errors).toEqual([]);
    };
    const run = async (body: () => Promise<void>) => {
      try {
        await body();
      } catch (primaryError) {
        try {
          await close();
        } catch (cleanupError) {
          throw new AggregateError(
            [primaryError, cleanupError],
            'Rice persona test body failed; fixture cleanup also failed.',
            { cause: primaryError },
          );
        }
        throw primaryError;
      }
      await close();
    };
    return {
      page,
      state,
      openDetails,
      openEditor,
      sidebar,
      run,
      holdRaw: () => {
        state.rawGate = rawGate.promise;
      },
      releaseRaw: rawGate.release,
      rawSent: rawSent.promise,
      holdWrite: () => {
        state.writeGate = writeGate.promise;
      },
      releaseWrite: writeGate.release,
    };
  }

  async function paint(locator: Locator) {
    await expect
      .poll(
        () =>
          locator.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            let ancestor: Element | null = node;
            while (ancestor) {
              const css = getComputedStyle(ancestor);
              if (
                Number(css.opacity) !== 1 ||
                css.visibility !== 'visible' ||
                css.display === 'none'
              )
                return false;
              ancestor = ancestor.parentElement;
            }
            const hit = document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            );
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              hit !== null &&
              node.contains(hit) &&
              !node
                .getAnimations({ subtree: true })
                .some(
                  (animation) =>
                    animation.playState === 'running' || animation.pending,
                )
            );
          }),
        { timeout: 5000 },
      )
      .toBe(true);
  }

  async function compareNavigationAppearance(
    f: Awaited<ReturnType<typeof fixture>>,
    name: string,
    color: 'violet' | 'teal',
    filename: string,
  ) {
    const read = (avatar: Locator) =>
      avatar.evaluate((node) => {
        const css = getComputedStyle(node);
        return {
          accent: css.getPropertyValue('--employee-start').trim(),
          background: css.backgroundColor,
          radius: css.borderTopLeftRadius,
          text: node.textContent,
        };
      });
    const detail = f.page.getByRole('dialog', {
      name: `${name}员工详情`,
      exact: true,
    });
    const card = detail.getByRole('region', {
      name: '基础与人设',
      exact: true,
    });
    const detailPaint = await read(
      card.locator(':scope > div > span[aria-hidden="true"]').first(),
    );
    expect(detailPaint.accent).toBe(employeeColorPalette[color].value);
    expect(detailPaint.background).toBe(
      color === 'violet' ? 'rgb(139, 92, 246)' : 'rgb(6, 182, 212)',
    );
    expect(detailPaint.text).toBe(Array.from(name)[0]);
    expect(detailPaint.radius).toBe('10px');
    await paint(detail);
    await detail.screenshot({
      path: resolve(appearanceEvidence, `${filename}-details.png`),
    });
    await detail.getByRole('button', { name: '关闭', exact: true }).click();
    await detail.waitFor({ state: 'detached' });
    const tree = f.page.getByRole('tree', { name: '员工与工作', exact: true });
    const sidebarAvatar = tree
      .getByRole('region', { name, exact: true })
      .locator('[role="treeitem"] > span > span')
      .first();
    expect(await read(sidebarAvatar)).toEqual(detailPaint);
    await tree.screenshot({
      path: resolve(appearanceEvidence, `${filename}-sidebar.png`),
    });
    await tree
      .getByRole('button', { name: `和 ${name} 开新会话`, exact: true })
      .click();
    await f.page
      .getByRole('textbox', { name: `给 ${name} 的消息`, exact: true })
      .waitFor();
    const conversation = f.page.locator('main > section[data-employee-accent]');
    expect(await conversation.getAttribute('data-employee-accent')).toBe(color);
    expect(
      await conversation.evaluate((node) =>
        getComputedStyle(node).getPropertyValue('--employee-start').trim(),
      ),
    ).toBe(detailPaint.accent);
    expect(
      await f.page.getByRole('dialog', { name: '选择 AI 员工' }).count(),
    ).toBe(0);
    await f.page.screenshot({
      path: resolve(appearanceEvidence, `${filename}-new-session.png`),
    });
    await f.openDetails(name);
  }

  it.each([
    { width: 1440, dark: false, entry: 'default' as const },
    { width: 390, dark: false, entry: 'default' as const },
    { width: 1440, dark: true, entry: 'assignment' as const },
    { width: 390, dark: true, entry: 'assignment' as const },
  ])(
    'saves the Rice persona through the real entry at $width px dark=$dark entry=$entry',
    async ({ width, dark, entry }) => {
      const f = await fixture({ width, dark, entry });
      await f.run(async () => {
        const composer = f.page.getByRole('textbox', {
          name: '给 Rice 的消息',
          exact: true,
        });
        if (width > 760) {
          // This business case needs a draft without selecting a pending
          // employee. Prepare it through the existing public settings action.
          await f.page
            .getByRole('region', { name: 'AI 员工空态', exact: true })
            .waitFor();
          await f.sidebar();
          await f.page
            .getByRole('button', { name: '设置', exact: true })
            .click();
          const settings = f.page.getByRole('dialog', {
            name: '设置',
            exact: true,
          });
          await settings
            .getByRole('button', { name: '工作方式', exact: true })
            .click();
          const work = settings.locator('[data-capability-scope="work"]');
          const group = work.locator(':scope > details');
          if ((await group.getAttribute('open')) === null)
            await group.locator(':scope > summary').click();
          const report = work.locator('[data-capability="report"]');
          if ((await report.getAttribute('open')) === null)
            await report.locator(':scope > summary').click();
          await report
            .getByRole('button', {
              name: '准备报告与文件交付任务',
              exact: true,
            })
            .click();
          await composer.waitFor();
          expect(new URL(f.page.url()).searchParams.get('session')).toBeNull();
          expect(
            await f.page
              .getByRole('treeitem')
              .filter({ hasText: '新会话' })
              .count(),
          ).toBe(0);
          expect(f.state.writes).toEqual([]);
          expect(f.state.unexpected).toEqual([]);
        }
        await composer.fill('不发送的原工作草稿。');
        await f.openDetails();
        const editor = await f.openEditor();
        await editor
          .getByRole('textbox', { name: '名字', exact: true })
          .fill('青禾');
        await editor
          .getByRole('radio', {
            name: employeeColorPalette.teal.label,
            exact: true,
          })
          .check();
        const mission = editor.getByRole('textbox', {
          name: '使命',
          exact: true,
        });
        expect(await mission.inputValue()).toBe('帮助完成研究');
        await mission.fill('完成研究并核对结论');
        const workStyle = editor.getByRole('textbox', {
          name: '工作方式',
          exact: true,
        });
        expect(await workStyle.inputValue()).toBe('按步骤交付');
        await workStyle.fill('先核对资料，再按步骤交付');
        await editor
          .getByRole('combobox', { name: '表达偏好', exact: true })
          .selectOption('exploratory');
        expect(await editor.getByRole('radio').count()).toBe(10);
        expect(
          await editor.getByText('头像颜色', { exact: true }).count(),
        ).toBe(0);
        const swatches = await editor
          .getByRole('group', { name: '头像颜色' })
          .locator('label > span[aria-hidden="true"]')
          .evaluateAll((nodes) =>
            nodes.map((node) => {
              const style = getComputedStyle(node);
              return {
                radius: style.borderTopLeftRadius,
                width: node.getBoundingClientRect().width,
                selected: node.textContent === '✓',
                outline: style.outlineStyle,
              };
            }),
          );
        expect(swatches).toHaveLength(10);
        expect(
          swatches.every(
            ({ radius, width }) => radius === '4px' && width === 16,
          ),
        ).toBe(true);
        expect(swatches.filter(({ selected }) => selected)).toEqual([
          { radius: '4px', width: 16, selected: true, outline: 'solid' },
        ]);
        expect(
          await editor
            .getByRole('button', { name: '关闭', exact: true })
            .count(),
        ).toBe(0);
        await paint(editor);
        const layout = await editor.evaluate((node) => {
          const bounds = (element: Element) => {
            const rect = element.getBoundingClientRect();
            return {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              right: rect.right,
              bottom: rect.bottom,
            };
          };
          const typography = (element: Element) => {
            const css = getComputedStyle(element);
            return {
              size: css.fontSize,
              lineHeight: css.lineHeight,
              weight: css.fontWeight,
            };
          };
          const form = node.querySelector('form')!,
            header = node.querySelector('header')!,
            title = header.querySelector('h2')!,
            back = header.querySelector('button')!,
            name = form.querySelector('input[data-employee-name]')!,
            label = form.querySelector('label')!,
            identity = name.closest('section')!,
            fields = form.querySelector('fieldset')!,
            palette = form.querySelector('fieldset fieldset > div')!,
            colorLabel = palette.querySelector('label')!,
            textarea = form.querySelector('textarea')!,
            footer = form.querySelector('footer')!,
            save = footer.querySelector('button[type="submit"]')!,
            style = getComputedStyle(node);
          return {
            dialog: bounds(node),
            preset: (node as HTMLElement).dataset.size,
            radius: style.borderTopLeftRadius,
            title: typography(title),
            titleBounds: bounds(title),
            backBounds: bounds(back),
            label: typography(label),
            value: typography(name),
            textarea: typography(textarea),
            textareaHeight: bounds(textarea).height,
            textareaRows: textarea.rows,
            avatarAligned: (() => {
              const avatar = bounds(
                identity.querySelector('span[aria-hidden="true"]')!,
              );
              const input = bounds(name.parentElement!);
              return (
                avatar.width === 44 &&
                avatar.height === 44 &&
                avatar.y === input.y &&
                avatar.bottom === input.bottom
              );
            })(),
            colorLabel: typography(colorLabel),
            colorColumns:
              getComputedStyle(palette).gridTemplateColumns.split(' ').length,
            identity: {
              avatar: getComputedStyle(
                identity.querySelector('span[aria-hidden="true"]')!,
              ).borderTopLeftRadius,
              border: getComputedStyle(identity).borderTopWidth,
              padding: getComputedStyle(identity).padding,
              background: getComputedStyle(identity).backgroundColor,
            },
            headerPadding: getComputedStyle(header).padding,
            fieldsPadding: getComputedStyle(fields).padding,
            footer: bounds(footer),
            footerPadding: getComputedStyle(footer).padding,
            button: {
              ...typography(save),
              height: getComputedStyle(save, '::before').height,
              radius: getComputedStyle(save).borderTopLeftRadius,
              frameRadius: style.getPropertyValue('--dsw-radius-md').trim(),
            },
          };
        });
        expect(layout.title).toEqual({
          size: '20px',
          lineHeight: '28px',
          weight: '600',
        });
        expect(layout.backBounds.width).toBe(width < 600 ? 44 : 32);
        expect(layout.backBounds.height).toBe(width < 600 ? 44 : 32);
        expect(layout.titleBounds.x - layout.backBounds.right).toBe(12);
        expect(layout.titleBounds.y + layout.titleBounds.height / 2).toBe(
          layout.backBounds.y + layout.backBounds.height / 2,
        );
        expect(layout.label).toEqual({
          size: '14px',
          lineHeight: '20px',
          weight: '500',
        });
        expect(layout.value).toEqual({
          size: width < 600 ? '16px' : '14px',
          lineHeight: width < 600 ? '24px' : '22px',
          weight: '400',
        });
        expect(layout.textarea).toEqual(layout.value);
        expect(layout.textareaRows).toBe(3);
        expect(layout.avatarAligned).toBe(true);
        expect(layout.textareaHeight).toBeGreaterThanOrEqual(
          3 * parseFloat(layout.textarea.lineHeight),
        );
        expect(layout.colorLabel).toEqual({
          size: '12px',
          lineHeight: '18px',
          weight: '400',
        });
        expect(layout.colorColumns).toBe(width < 600 ? 5 : 10);
        expect(layout.identity).toEqual({
          avatar: '10px',
          border: '0px',
          padding: '0px',
          background: 'rgba(0, 0, 0, 0)',
        });
        expect(layout.headerPadding).toBe(
          width < 600 ? '20px 16px' : '20px 24px',
        );
        expect(layout.fieldsPadding).toBe('0px');
        expect(layout.footerPadding).toBe(layout.headerPadding);
        expect(layout.button).toMatchObject({
          size: '14px',
          lineHeight: '22px',
          weight: '400',
          height: '36px',
          radius: layout.button.frameRadius,
        });
        expect(layout.dialog.bottom - layout.footer.bottom).toBe(1);
        expect(layout.preset).toBe('default');
        const geometry = await measureFixedDialog(editor, {
          simulateClassicScrollbar: width >= 600,
        });
        expect(geometry.width).toBe(
          width < 600 ? geometry.viewportWidth - 32 : 560,
        );
        expect(geometry.left).toBeCloseTo(
          (geometry.viewportWidth - geometry.width) / 2,
          0,
        );
        expect(layout.radius).toBe('28px');
        const editorPaint = await editor.evaluate((node, darkMode) => {
          const css = getComputedStyle(node),
            input = node.querySelector('input')!;
          const rect = node.getBoundingClientRect();
          return {
            surface: css.backgroundColor,
            expectedSurface: css
              .getPropertyValue(
                darkMode
                  ? '--dsw-static-neutral-bluish-850'
                  : '--dsw-static-neutral-bluish-00',
              )
              .trim(),
            font: getComputedStyle(input).fontFamily,
            bounds: { x: rect.x, right: rect.right },
            overflow: node.scrollWidth > node.clientWidth,
            theme: document.documentElement.dataset.theme,
          };
        }, dark);
        expect(editorPaint.surface).toBe(editorPaint.expectedSurface);
        expect(editorPaint.font).toMatch(/sans-serif/);
        expect(editorPaint.theme).toBe(dark ? 'dark' : 'light');
        expect(editorPaint.bounds.x).toBeGreaterThanOrEqual(0);
        expect(editorPaint.bounds.right).toBeLessThanOrEqual(width);
        expect(editorPaint.overflow).toBe(false);
        await editor.screenshot({
          path: resolve(
            evidence,
            `rice-editor-${width}-${dark ? 'dark' : 'light'}.png`,
          ),
        });
        // The shared dialog retains focus and its pinned footer as the fields scroll.
        await f.page.setViewportSize({ width, height: 480 });
        await paint(editor);
        const fields = editor.locator('form > div:has(> fieldset)'),
          footer = editor.locator('footer'),
          saveButton = editor.getByRole('button', {
            name: '保存',
            exact: true,
          }),
          backButton = editor.getByRole('button', {
            name: '返回员工详情',
            exact: true,
          });
        expect(
          await fields.evaluate(
            (node) => node.scrollHeight > node.clientHeight,
          ),
        ).toBe(true);
        const footerBefore = await footer.boundingBox();
        await fields.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        expect(await footer.boundingBox()).toEqual(footerBefore);
        await saveButton.focus();
        await f.page.keyboard.press('Tab');
        await expect
          .poll(() =>
            backButton.evaluate((node) => document.activeElement === node),
          )
          .toBe(true);
        await f.page.keyboard.press('Shift+Tab');
        await expect
          .poll(() =>
            saveButton.evaluate((node) => document.activeElement === node),
          )
          .toBe(true);
        await f.page.setViewportSize({
          width,
          height: width < 600 ? 844 : 1000,
        });
        await paint(editor);
        await editor.getByRole('button', { name: '保存', exact: true }).click();
        const saved = f.page.getByRole('dialog', {
          name: '青禾员工详情',
          exact: true,
        });
        const card = saved.getByRole('region', {
          name: '基础与人设',
          exact: true,
        });
        await card
          .getByRole('heading', { name: '青禾', exact: true })
          .waitFor();
        expect(f.state.writes).toHaveLength(1);
        const write = f.state.writes[0]!;
        expect(write.instanceId).toBe(id(7));
        expect(write.body).toMatchObject({
          workspaceId: id(4),
          expectedRevision: 2,
          profile: {
            name: '青禾',
            mission: '完成研究并核对结论',
            workStyle: '先核对资料，再按步骤交付',
            expressionStyle: 'exploratory',
            appearance: {
              accentColor: 'teal',
            },
          },
        });
        if (!('profile' in write.body)) throw Error('Expected profile patch');
        expect(write.body.profile.appearance).toEqual({ accentColor: 'teal' });
        expect(write.body.profile).not.toHaveProperty('description');
        expect(write.body.profile).not.toHaveProperty('role');
        expect(f.state.instances[0]!.profile).toMatchObject({
          description: '保留未由表单修改的个人简介',
          role: '保留未由表单修改的个人角色',
        });
        expect(write.body).not.toHaveProperty('operation');
        expect(write.body.requestId).toMatch(/^[0-9a-f-]{36}$/);
        await paint(saved);
        const cardPaint = await card.evaluate((node, darkMode) => {
          const css = getComputedStyle(node);
          return {
            surface: css.backgroundColor,
            text: css.color,
            expectedSurface: css
              .getPropertyValue(
                darkMode
                  ? '--dsw-static-neutral-bluish-875'
                  : '--dsw-static-neutral-bluish-00',
              )
              .trim(),
            expectedText: css
              .getPropertyValue(
                darkMode
                  ? '--dsw-static-neutral-bluish-50'
                  : '--dsw-static-neutral-bluish-1000',
              )
              .trim(),
            accent: css.getPropertyValue('--employee-start').trim(),
          };
        }, dark);
        expect(cardPaint.surface).toBe(cardPaint.expectedSurface);
        expect(cardPaint.text).toBe(cardPaint.expectedText);
        expect(cardPaint.accent).toBe(employeeColorPalette.teal.value);
        await saved.screenshot({
          path: resolve(
            evidence,
            `rice-saved-${width}-${dark ? 'dark' : 'light'}.png`,
          ),
        });
        await saved.getByRole('button', { name: '关闭', exact: true }).click();
        const renamedComposer = f.page.getByRole('textbox', {
          name: '给 青禾 的消息',
          exact: true,
        });
        await renamedComposer.waitFor();
        expect(await renamedComposer.inputValue()).toBe('不发送的原工作草稿。');
        await f.page
          .getByRole('heading', { name: '与 青禾 工作', exact: true })
          .waitFor();
        await f.sidebar();
        const entryButton = f.page.getByRole('button', {
          name: '查看青禾详情',
          exact: true,
        });
        await entryButton.waitFor();
        expect(
          await entryButton.evaluate((node) =>
            getComputedStyle(node).getPropertyValue('--employee-start').trim(),
          ),
        ).toBe(employeeColorPalette.teal.value);
        await writeFile(
          resolve(
            evidence,
            `rice-paint-${width}-${dark ? 'dark' : 'light'}.json`,
          ),
          JSON.stringify(
            { editorPaint, layout, cardPaint, entry, write },
            null,
            2,
          ),
        );
      });
    },
    40_000,
  );

  it.each([
    { kind: 'general' as const, name: 'Rice', index: 0 },
    { kind: 'custom' as const, name: '流程哥', index: 1 },
  ])(
    'keeps untouched defaults inherited in a $kind name-only save through the real entry',
    async ({ kind, name, index }) => {
      const f = await fixture();
      await f.run(async () => {
        const before = structuredClone(f.state.instances[index]!);
        await f.openDetails(name);
        const editor = await f.openEditor();
        const renamed = kind === 'general' ? '青禾' : '青禾自定义';
        await editor
          .getByRole('textbox', { name: '名字', exact: true })
          .fill(renamed);
        await editor.getByRole('button', { name: '保存', exact: true }).click();
        await f.page
          .getByRole('dialog', { name: `${renamed}员工详情`, exact: true })
          .waitFor();
        expect(f.state.writes).toHaveLength(1);
        const write = f.state.writes[0]!;
        if (!('profile' in write.body)) throw Error('Expected profile write');
        expect(write.instanceId).toBe(before.id);
        expect(write.body.profile).not.toHaveProperty('mission');
        expect(write.body.profile).not.toHaveProperty('workStyle');
        expect(write.body.profile).not.toHaveProperty('appearance');
        expect(write.body.profile).toEqual(
          kind === 'general'
            ? { name: renamed }
            : { ...before.profile, name: renamed },
        );
        expect(f.state.instances[index]!.profile).toEqual({
          ...before.profile,
          name: renamed,
        });
        expect(f.state.instances[index]!.revision).toBe(before.revision + 1);
      });
    },
  );

  it('returns without a write when the empty Rice or saved custom persona was not edited', async () => {
    for (const [name, index] of [
      ['Rice', 0],
      ['流程哥', 1],
    ] as const) {
      const f = await fixture();
      await f.run(async () => {
        if (index === 0) f.state.instances[index]!.profile = {};
        const before = structuredClone(f.state.instances[index]!);
        await f.openDetails(name);
        const editor = await f.openEditor();
        await editor.getByRole('button', { name: '保存', exact: true }).click();
        await f.page
          .getByRole('dialog', { name: `${name}员工详情`, exact: true })
          .waitFor();
        expect(f.state.writes).toEqual([]);
        expect(f.state.instances[index]).toEqual(before);
      });
    }
  });

  it('persists explicitly edited default-valued text and expression without copying the other displayed defaults', async () => {
    const f = await fixture();
    await f.run(async () => {
      f.state.instances[0]!.profile = {};
      await f.openDetails();
      const editor = await f.openEditor();
      const mission = editor.getByRole('textbox', {
        name: '使命',
        exact: true,
      });
      const originalMission = await mission.inputValue();
      const expression = editor.getByRole('combobox', {
        name: '表达偏好',
        exact: true,
      });
      expect(await expression.inputValue()).toBe('structured');
      await mission.fill('临时编辑的使命');
      await mission.fill(originalMission);
      await expression.selectOption('concise');
      await expression.selectOption('structured');
      await editor.getByRole('button', { name: '保存', exact: true }).click();
      await f.page
        .getByRole('dialog', { name: 'Rice员工详情', exact: true })
        .waitFor();
      expect(f.state.writes).toHaveLength(1);
      const write = f.state.writes[0]!;
      if (!('profile' in write.body)) throw Error('Expected profile patch');
      expect(write.body.profile).toEqual({
        mission: originalMission,
        expressionStyle: 'structured',
      });
      expect(f.state.instances[0]!.profile).toEqual(write.body.profile);
    });
  });

  it.each(['general', 'custom'] as const)(
    'saves only edited avatar color leaves for %s through the real entry',
    async (kind) => {
      const index = kind === 'general' ? 0 : 1;
      const name = kind === 'general' ? 'Rice' : '流程哥';
      for (const personalAvatarValue of [false, true]) {
        const f = await fixture({
          appearance: personalAvatarValue
            ? { avatarValue: '/personal-avatar.png' }
            : undefined,
        });
        await f.run(async () => {
          const before = structuredClone(f.state.instances[index]!);
          const detail = () =>
            f.page.getByRole('dialog', {
              name: `${name}员工详情`,
              exact: true,
            });
          await f.openDetails(name);
          const screenshotName = `${kind}-${personalAvatarValue ? 'personal-avatar' : 'default'}`;
          await compareNavigationAppearance(
            f,
            name,
            'violet',
            `${screenshotName}-inherited-color`,
          );
          let editor = await f.openEditor();
          expect(
            await editor
              .getByRole('radio', {
                name: employeeColorPalette.violet.label,
                exact: true,
              })
              .isChecked(),
          ).toBe(true);
          await editor
            .getByRole('button', { name: '保存', exact: true })
            .click();
          await detail().waitFor();
          expect(f.state.writes).toEqual([]);
          expect(f.state.instances[index]).toEqual(before);

          // The existing dirty-field behavior retains a deliberate edit even
          // after the user returns to the original displayed default color.
          editor = await f.openEditor();
          await editor
            .getByRole('radio', {
              name: employeeColorPalette.teal.label,
              exact: true,
            })
            .check();
          await editor
            .getByRole('radio', {
              name: employeeColorPalette.violet.label,
              exact: true,
            })
            .check();
          await editor
            .getByRole('button', { name: '保存', exact: true })
            .click();
          await detail().waitFor();
          expect(f.state.writes).toHaveLength(1);
          expect(f.state.instances[index]!.profile.appearance).toEqual({
            ...before.profile.appearance,
            accentColor: 'violet',
          });

          editor = await f.openEditor();
          await editor
            .getByRole('radio', {
              name: employeeColorPalette.teal.label,
              exact: true,
            })
            .check();
          await editor
            .getByRole('button', { name: '保存', exact: true })
            .click();
          await detail().waitFor();
          expect(f.state.writes).toHaveLength(2);
          for (const [writeIndex, color] of ['violet', 'teal'].entries()) {
            const write = f.state.writes[writeIndex]!;
            if (!('profile' in write.body))
              throw Error('Expected profile write');
            expect(write.instanceId).toBe(before.id);
            expect(write.body.expectedRevision).toBe(
              before.revision + writeIndex,
            );
            expect(write.body.profile).toEqual(
              kind === 'general'
                ? { appearance: { accentColor: color } }
                : {
                    ...before.profile,
                    appearance: {
                      ...before.profile.appearance,
                      accentColor: color,
                    },
                  },
            );
          }
          expect(f.state.instances[index]!.profile).toEqual({
            ...before.profile,
            appearance: { ...before.profile.appearance, accentColor: 'teal' },
          });
          expect(
            f.state.instances[index]!.profile.appearance,
          ).not.toHaveProperty('avatarType');
          expect(f.state.instances[index]!.revision).toBe(before.revision + 2);
          await compareNavigationAppearance(
            f,
            name,
            'teal',
            `${screenshotName}-edited-color`,
          );
        });
      }
    },
  );

  it('keeps missing and partial persona capability closed at the real detail entry', async () => {
    for (const fields of ['missing', 'style'] as const) {
      const f = await fixture({ fields });
      await f.run(async () => {
        await expect.poll(() => f.state.instanceReads).toEqual([id(7)]);
        expect(f.state.rawReads).toEqual([]);
        expect(f.state.writes).toEqual([]);
        const detail = await f.openDetails();
        expect(
          await detail
            .getByRole('button', { name: '编辑员工', exact: true })
            .count(),
        ).toBe(0);
        expect(f.state.rawReads).toEqual([]);
        expect(f.state.instanceReads).toEqual([id(7), id(7)]);
        expect(f.state.writes).toEqual([]);
      });
    }
  }, 30_000);

  it('keeps the failed Rice draft and request identity while the existing save lock protects every exit', async () => {
    const f = await fixture({ width: 390 });
    await f.run(async () => {
      f.state.saveStatus = 503;
      await f.openDetails();
      const editor = await f.openEditor();
      await editor
        .getByRole('textbox', { name: '名字', exact: true })
        .fill('青禾');
      await editor.getByRole('button', { name: '保存', exact: true }).click();
      await editor.getByRole('alert').waitFor();
      expect(
        await editor
          .getByRole('textbox', { name: '名字', exact: true })
          .inputValue(),
      ).toBe('青禾');
      expect(f.state.instances[0]!.revision).toBe(2);
      f.holdWrite();
      f.state.saveStatus = 200;
      await editor.getByRole('button', { name: '保存', exact: true }).click();
      await expect.poll(() => f.state.writes.length).toBe(2);
      expect(
        await editor
          .getByRole('button', { name: '返回员工详情', exact: true })
          .isDisabled(),
      ).toBe(true);
      expect(
        await editor
          .getByRole('button', { name: '取消', exact: true })
          .isDisabled(),
      ).toBe(true);
      await f.page.keyboard.press('Escape');
      expect(await editor.isVisible()).toBe(true);
      expect(f.state.writes[0]!.body).toEqual(f.state.writes[1]!.body);
      f.releaseWrite();
      await f.page
        .getByRole('dialog', { name: '青禾员工详情', exact: true })
        .waitFor();
    });
  }, 30_000);

  it('rejects changed raw identity or a forbidden outgoing raw field without a persona write', async () => {
    const cases: Array<Partial<EmployeeInstance>> = [
      { revision: 99 },
      { workspaceId: id(44) },
      { archivedAt: now },
      { source: { kind: 'tenant_version', employeeVersionId: id(888) } },
    ];
    for (const rawOverride of cases) {
      const f = await fixture();
      await f.run(async () => {
        f.state.rawOverride = rawOverride;
        await f.openDetails();
        const editor = await f.openEditor();
        await editor.getByRole('alert').waitFor();
        expect(await editor.getByRole('textbox').count()).toBe(0);
        expect(f.state.writes).toEqual([]);
      });
    }
    const f = await fixture({ fields: 'visible-only' });
    await f.run(async () => {
      await f.openDetails('流程哥');
      const editor = await f.openEditor();
      await editor
        .getByRole('textbox', { name: '名字', exact: true })
        .fill('改名流程哥');
      await editor.getByRole('button', { name: '保存', exact: true }).click();
      await editor.getByRole('alert').waitFor();
      expect(f.state.writes).toEqual([]);
    });
  }, 50_000);

  it('cancels a pending Rice read and opens the other real employee without reusing the late raw profile', async () => {
    const f = await fixture({ width: 390 });
    await f.run(async () => {
      f.holdRaw();
      await f.openDetails();
      const editor = await f.openEditor();
      await expect.poll(() => f.state.rawReads.length).toBe(1);
      await editor
        .getByRole('button', { name: '返回员工详情', exact: true })
        .click();
      await f.page
        .getByRole('dialog', { name: 'Rice员工详情', exact: true })
        .getByRole('button', { name: '关闭', exact: true })
        .click();
      await f.openDetails('流程哥');
      const other = await f.openEditor();
      await other.getByRole('textbox', { name: '名字', exact: true }).waitFor();
      f.releaseRaw();
      await f.rawSent;
      expect(
        await other
          .getByRole('textbox', { name: '名字', exact: true })
          .inputValue(),
      ).toBe('流程哥');
      await other.getByRole('button', { name: '取消', exact: true }).click();
      await f.page
        .getByRole('dialog', { name: '流程哥员工详情', exact: true })
        .waitFor();
      expect(f.state.writes).toEqual([]);
      expect(f.state.rawReads).toEqual([id(7), id(17)]);
    });
  }, 30_000);

  it('keeps a mismatched Rice source receipt out of the local saved identity', async () => {
    const f = await fixture();
    await f.run(async () => {
      await f.openDetails();
      const editor = await f.openEditor();
      await editor
        .getByRole('textbox', { name: '名字', exact: true })
        .fill('青禾');
      f.state.receiptOverride = {
        source: {
          kind: 'tenant_version',
          employeeVersionId: id(888),
        },
      };
      await editor.getByRole('button', { name: '保存', exact: true }).click();
      await editor.getByRole('alert').waitFor();
      expect(f.state.writes).toHaveLength(1);
      expect(await editor.isVisible()).toBe(true);
      expect(
        await editor
          .getByRole('textbox', { name: '名字', exact: true })
          .inputValue(),
      ).toBe('青禾');
      await editor.getByRole('button', { name: '取消', exact: true }).click();
      const unchanged = f.page.getByRole('dialog', {
        name: 'Rice员工详情',
        exact: true,
      });
      await unchanged
        .getByRole('heading', { name: 'Rice', exact: true })
        .waitFor();
      expect(
        await unchanged
          .getByRole('heading', { name: '青禾', exact: true })
          .count(),
      ).toBe(0);
    });
  }, 30_000);
});
