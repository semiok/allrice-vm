/** Actual tenant, detail, native Modal and lifecycle UI; scoped synthetic HTTP. */
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  defaultUserPreferences,
  defaultWorkAutomation,
  EmployeeDetailsSchema,
  EmployeeInstanceLifecycleInputSchema,
  EmployeeInstanceSchema,
  EmployeeSkillCatalogSchema,
  PersonalSceneSkillCatalogSchema,
  employeeColorPalette,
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
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}
const json = (value: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(value),
});
async function expectMobileRoot(dialog: Locator) {
  const geometry = await measureFixedDialog(dialog, {
    simulateClassicScrollbar: true,
  });
  const style = await dialog.evaluate((node) => {
    const heading = node.querySelector('h2')!;
    return {
      gutter: innerWidth <= 600 ? 16 : 24,
      preset: (node as HTMLElement).dataset.size,
      radius: getComputedStyle(node).borderRadius,
      font: getComputedStyle(heading).fontSize,
      line: getComputedStyle(heading).lineHeight,
    };
  });
  expect(style.preset).toBe('default');
  expect(geometry.width).toBe(
    Math.min(560, geometry.viewportWidth - style.gutter * 2),
  );
  expect(geometry.left + geometry.width / 2).toBeCloseTo(
    geometry.viewportWidth / 2,
    0,
  );
  expect(geometry.top).toBeGreaterThanOrEqual(style.gutter);
  expect(geometry.top + geometry.height).toBeLessThanOrEqual(
    geometry.viewportHeight - style.gutter,
  );
  expect(style.radius).toBe('28px');
  expect(style.font).toBe('20px');
  expect(style.line).toBe('28px');
  console.info(
    'U1 archive mobile root geometry',
    JSON.stringify({ ...geometry, ...style }),
  );
}
async function expectMobileConfirmation(dialog: Locator) {
  const geometry = await measureFixedDialog(dialog, {
    simulateClassicScrollbar: true,
  });
  const card = await dialog.evaluate((node) => ({
    gutter: innerWidth <= 600 ? 16 : 24,
    preset: (node as HTMLElement).dataset.size,
    radius: getComputedStyle(node).borderRadius,
    font: getComputedStyle(node.querySelector('h2')!).fontSize,
    line: getComputedStyle(node.querySelector('h2')!).lineHeight,
    buttons: [...node.querySelectorAll('footer button')].map(
      (button) => getComputedStyle(button, '::before').height,
    ),
  }));
  expect(card.preset).toBe('confirm');
  expect(geometry.width).toBe(
    Math.min(528, geometry.viewportWidth - card.gutter * 2),
  );
  expect(geometry.left).toBeCloseTo(
    (geometry.viewportWidth - geometry.width) / 2,
    0,
  );
  expect(geometry.right).toBeCloseTo(geometry.left, 0);
  expect(geometry.height).toBeLessThan(
    geometry.viewportHeight - card.gutter * 2,
  );
  expect(card.radius).toBe('28px');
  expect(card.font).toBe('20px');
  expect(card.line).toBe('28px');
  expect(card.buttons).toEqual(['32px', '36px']);
  console.info(
    'U1 archive mobile confirmation geometry',
    JSON.stringify({ ...geometry, ...card }),
  );
}
function instance(n: number, archived = false) {
  return EmployeeInstanceSchema.parse({
    id: id(n),
    assignmentId: id(n),
    organizationId: id(3),
    workspaceId: id(4),
    ownerId: id(5),
    kind: n === 7 ? 'general' : 'custom',
    revision: 2,
    profile: {
      name: n === 7 ? 'Rice' : '流程哥',
      mission: '保留现使命',
      workStyle: '保留现工作方式',
      appearance: {
        avatarType: 'initials',
        avatarValue: n === 7 ? 'R' : '流',
        accentColor: 'teal',
      },
    },
    creationSource: { kind: 'tenant_version', employeeVersionId: id(n + 1) },
    source: { kind: 'tenant_version', employeeVersionId: id(n + 1) },
    createdAt: now,
    updatedAt: now,
    archivedAt: archived ? now : null,
  });
}
function details(n: number, canArchive = n !== 7) {
  const data = employeeDetailsFixture();
  data.profile.instanceId = id(n);
  data.profile.kind = n === 7 ? 'general' : 'custom';
  data.profile.name = n === 7 ? 'Rice' : '流程哥';
  data.profile.revision = 2;
  data.profile.source = instance(n).source;
  const appearance = instance(n).profile.appearance;
  if (
    appearance === undefined ||
    appearance.avatarType === undefined ||
    appearance.avatarValue === undefined
  ) {
    throw new Error('This archive fixture requires a complete appearance');
  }
  data.profile.appearance = {
    avatarType: appearance.avatarType,
    avatarValue: appearance.avatarValue,
    ...(appearance.accentColor === undefined
      ? {}
      : { accentColor: appearance.accentColor }),
  };
  data.profile.canArchive = canArchive;
  data.profile.isDefaultRice = n === 7;
  data.content.instanceId = id(n);
  data.content.employeeId = id(n + 2);
  return EmployeeDetailsSchema.parse(data);
}
const session = (n: number) => ({
  id: id(n === 17 ? 1 : 2),
  ownerId: id(5),
  title: n === 17 ? '保留的员工旧对话' : 'Rice 的工作',
  employeeAssignmentId: id(n),
  employeeInstanceId: id(n),
  employeeVersionId: id(n + 1),
  employeeName: n === 17 ? '流程哥' : 'Rice',
  visibility: 'private',
  updatedAt: now,
  archivedAt: null,
});

suite('U1 employee archive lifecycle', () => {
  let browser: Browser, server: Server, origin: string;
  const evidence = process.env.ALLRICE_RUN_PASS_A_EVIDENCE
    ? resolve(
        process.env.HOME!,
        '..',
        'evidence',
        process.env.ALLRICE_RUN_PASS_A_EVIDENCE,
        'archive',
      )
    : resolve('.local/met249-u1-archive');
  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const result = await build({
      entryPoints: ['apps/web/test/employee-archive-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/employee-archive-fixture',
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
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/employee-archive-page.css"><div id="root"></div><script type="module" src="/employee-archive-page.js"></script>',
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No fixture port');
    origin = `http://127.0.0.1:${address.port}`;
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
    console.info(`U1 archive evidence: ${evidence}`);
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
      native?: boolean;
      zero?: boolean;
      dark?: boolean;
      archived?: boolean;
      shared?: boolean;
      cannotArchive?: boolean;
      paginate?: boolean;
      holdWrite?: boolean;
      holdSelected?: boolean;
      generalEmpty?: boolean;
      sessionArchived?: boolean;
      failArchivedSessions?: boolean;
      selectedRice?: boolean;
      withdrawn?: boolean;
      archiveSamples?: boolean;
    } = {},
  ) {
    const page = await browser.newPage({
      viewport: { width: options.width ?? 1440, height: 950 },
      colorScheme: options.dark ? 'dark' : 'light',
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(8000);
    const preferences = {
      ...defaultUserPreferences,
      appearance: options.dark ? ('dark' as const) : ('light' as const),
    };
    const writeGate = gate(),
      selectedGate = gate();
    const state = {
      instances: [instance(7), instance(17, options.archived)],
      withdrawnInstanceIds: new Set(options.withdrawn ? [id(17)] : []),
      writes: [] as Array<{
        path: string;
        body: ReturnType<typeof EmployeeInstanceLifecycleInputSchema.parse>;
      }>,
      blockedWrites: [] as string[],
      errors: [] as string[],
      historyReads: [] as string[],
      historyStatus: 200,
      heldHistory: null as Promise<void> | null,
      failWrite: false,
      deny: false,
      restoreQuotaFull: false,
      dropReceipt: false,
      readbackStatus: 200,
      failReadback: false,
      dropReadback: false,
      failAfterActiveRead: false,
      heldWrite: options.holdWrite ? writeGate.promise : null,
      heldSelected: options.holdSelected ? selectedGate.promise : null,
      heldSelectedId: id(17),
      holdActiveSelectedOnly: false,
      selectedReads: 0,
      archivedSessionReads: 0,
      failArchivedSessions: Boolean(options.failArchivedSessions),
      sessionTitles: new Map<string, string>(),
      sessionArchived: options.sessionArchived ?? false,
      sessionWrites: [] as unknown[],
      unsupported: [] as string[],
    };
    if (options.archiveSamples) {
      const sampleNames = [
        '市场调研助理',
        '合同审阅专员',
        '负责跨团队交付跟进的项目进度与风险核对助理',
        '客户支持分析',
        '财务报表校对',
      ];
      const accents = ['blue', 'orange', 'violet', 'green', 'rose'] as const;
      for (const [index, name] of sampleNames.entries()) {
        const sample = instance(30 + index, true);
        sample.profile.name = name;
        sample.profile.appearance = {
          avatarType: 'initials',
          avatarValue: name[0]!,
          accentColor: accents[index]!,
        };
        state.instances.push(sample);
      }
    }
    const flowName = options.generalEmpty ? '项目助理' : '流程哥';
    if (options.generalEmpty) {
      state.instances[1]!.kind = 'general';
      state.instances[1]!.profile = {};
    }
    const currentDetails = (n: number, canArchive = n !== 7) => {
      const data = details(n, canArchive);
      if (n === 17 && (options.native || options.zero)) {
        const instance = state.instances[1]!;
        data.profile.revision = instance.revision;
        data.profile.name = instance.profile.name ?? '流程哥';
        data.profile.editableFields = [
          'name',
          'appearance',
          'mission',
          'workStyle',
          'expressionStyle',
        ];
      }
      if (n === 17 && options.generalEmpty) {
        data.profile.kind = 'general';
        data.profile.name = flowName;
        data.profile.appearance = {
          avatarType: 'initials',
          avatarValue: '项',
          accentColor: 'rose',
        };
      }
      return EmployeeDetailsSchema.parse(data);
    };
    const currentSession = (n: number) => {
      const row = session(n);
      return {
        ...row,
        title: state.sessionTitles.get(row.id) ?? row.title,
        employeeName: n === 17 ? flowName : row.employeeName,
        archivedAt: n === 17 && state.sessionArchived ? now : null,
      };
    };
    page.on('pageerror', (error) => state.errors.push(error.message));
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request(),
        url = new URL(request.url()),
        path = url.pathname;
      if (
        (options.native || options.zero) &&
        (path.includes('scene-skills') ||
          path.includes('scene-files') ||
          path.includes('scene-reads'))
      )
        state.unsupported.push(path);
      const skillCatalog = path.match(
        /^\/api\/v1\/employee-instances\/([^/]+)\/skills$/,
      );
      if (skillCatalog && request.method() === 'GET' && !options.shared) {
        const current = state.instances.find(
          (row) => row.id === skillCatalog[1],
        );
        expect(current).toBeDefined();
        expect(current!.ownerId).toBe(id(5));
        expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
        expect(url.searchParams.get('workspaceId')).toBe(id(4));
        expect(request.headers()['x-allrice-workspace-id']).toBe(id(4));
        return route.fulfill(
          current!.archivedAt
            ? json(
                {
                  error: {
                    code: 'EMPLOYEE_INSTANCE_ARCHIVED',
                    message:
                      'AI 员工已归档，可以查看历史；恢复后才能继续工作。',
                  },
                },
                409,
              )
            : json(
                EmployeeSkillCatalogSchema.parse({
                  instanceId: current!.id,
                  canInstall: true,
                  platformSkills: [],
                  personalSkills: [],
                }),
              ),
        );
      }
      const single =
        /^\/api\/v1\/employee-instances\/([a-f0-9-]{36})(?:\/(lifecycle|content|scene-skills))?$/.exec(
          path,
        );
      if (single) {
        const current = state.instances.find((row) => row.id === single[1]);
        if (!current)
          return route.fulfill(
            json(
              { error: { code: 'RESOURCE_NOT_FOUND', message: 'Unavailable' } },
              404,
            ),
          );
        if (single[2] === 'scene-skills') {
          expect(request.method()).toBe('GET');
          expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
          expect(url.searchParams.get('workspaceId')).toBe(id(4));
          expect(request.headers()['x-allrice-workspace-id']).toBe(id(4));
          return route.fulfill(
            current.archivedAt
              ? json(
                  {
                    error: {
                      code: 'EMPLOYEE_INSTANCE_ARCHIVED',
                      message:
                        'AI 员工已归档，可以查看历史；恢复后才能继续工作。',
                    },
                  },
                  409,
                )
              : json(
                  PersonalSceneSkillCatalogSchema.parse({
                    instanceId: current.id,
                    revision: 0,
                    skills: [],
                  }),
                ),
          );
        }
        if (single[2] === 'lifecycle') {
          const body = EmployeeInstanceLifecycleInputSchema.parse(
            request.postDataJSON(),
          );
          state.writes.push({ path, body });
          if (state.heldWrite) await state.heldWrite;
          if (
            state.deny ||
            (body.operation === 'restore' &&
              state.withdrawnInstanceIds.has(current.id))
          )
            return route.fulfill(
              json(
                {
                  error: {
                    code: 'AUTHORIZATION_DENIED',
                    message: '没有访问权限。',
                  },
                },
                403,
              ),
            );
          if (body.operation === 'restore' && state.restoreQuotaFull)
            return route.fulfill(
              json(
                {
                  error: {
                    code: 'QUOTA_EXCEEDED',
                    message: '每人最多 3 个员工',
                  },
                },
                409,
              ),
            );
          if (current.id === id(7) && body.operation === 'archive')
            return route.fulfill(
              json(
                {
                  error: {
                    code: 'DEFAULT_EMPLOYEE_PROTECTED',
                    message: '默认员工不能归档。',
                  },
                },
                409,
              ),
            );
          if (state.failWrite || body.expectedRevision !== current.revision)
            return route.fulfill(
              json(
                {
                  error: {
                    code: 'VERSION_CONFLICT',
                    message: '员工已变化，请重试。',
                  },
                },
                409,
              ),
            );
          current.revision++;
          current.archivedAt = body.operation === 'archive' ? now : null;
          if (state.dropReceipt) {
            state.dropReceipt = false;
            return route.abort('failed');
          }
          return route.fulfill(json({ instance: current }));
        }
        if (options.native && request.method() === 'PATCH' && !single[2]) {
          const { expectedRevision, profile } = request.postDataJSON();
          expect(expectedRevision).toBe(current.revision);
          current.profile = EmployeeInstanceSchema.shape.profile.parse(profile);
          current.revision++;
          return route.fulfill(json({ instance: current }));
        }
        if (request.method() !== 'GET') {
          state.blockedWrites.push(path);
          return route.fulfill(
            json({ error: { message: 'not part of this fixture' } }, 409),
          );
        }
        if (single[2] === 'content')
          return route.fulfill(
            current.archivedAt
              ? json(
                  {
                    error: {
                      code: 'EMPLOYEE_INSTANCE_ARCHIVED',
                      message:
                        'AI 员工已归档，可以查看历史；恢复后才能继续工作。',
                    },
                  },
                  409,
                )
              : json(
                  currentDetails(
                    current.id === id(7) ? 7 : 17,
                    current.id !== id(7) && !options.cannotArchive,
                  ),
                ),
          );
        state.selectedReads++;
        const snapshot = structuredClone(current);
        if (
          state.heldSelected &&
          current.id === state.heldSelectedId &&
          (!state.holdActiveSelectedOnly || !snapshot.archivedAt)
        )
          await state.heldSelected;
        if (state.dropReadback) return route.abort('failed');
        if (state.readbackStatus !== 200)
          return route.fulfill(
            json(
              { error: { message: '没有访问权限。' } },
              state.readbackStatus,
            ),
          );
        if (state.failReadback)
          return route.fulfill(
            json({ error: { message: '读取暂不可用。' } }, 503),
          );
        if (
          state.failAfterActiveRead &&
          current.id === id(17) &&
          !snapshot.archivedAt
        )
          state.failReadback = true;
        return route.fulfill(json({ instance: snapshot }));
      }
      if (path === '/api/v1/employee-instances' && request.method() === 'GET') {
        state.historyReads.push(url.searchParams.get('beforeId') ?? 'first');
        if (state.heldHistory) await state.heldHistory;
        if (state.historyStatus !== 200)
          return route.fulfill(
            json({ error: { message: '没有访问权限。' } }, state.historyStatus),
          );
        const first = options.paginate && !url.searchParams.has('beforeId');
        const instances = first
          ? [state.instances[0]!]
          : options.paginate
            ? [state.instances[1]!]
            : state.instances;
        return route.fulfill(
          json({
            instances,
            ...(first
              ? {}
              : {
                  restorableInstances: state.restoreQuotaFull
                    ? []
                    : state.instances.filter(
                        ({ id, archivedAt }) =>
                          archivedAt && !state.withdrawnInstanceIds.has(id),
                      ),
                }),
            nextBeforeId: first ? id(7) : null,
          }),
        );
      }
      if (path.includes('/ai-instances/') && path.endsWith('/content')) {
        const shared = currentDetails(17);
        shared.profile.canArchive = false;
        shared.profile.canMaintainPersonal = false;
        shared.profile.editableFields = [];
        shared.profile.expressionStyle = undefined;
        shared.profile.personalFields = [];
        shared.content.common = [];
        shared.content.scenes = [];
        shared.content.sources = [];
        shared.content.layers = [];
        return route.fulfill(
          json({
            organizationId: id(3),
            userId: id(5),
            visibility: 'shared_only',
            details: shared,
          }),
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
              sessions: [currentSession(17), currentSession(7)].filter(
                (row) => !row.archivedAt,
              ),
              sessionModels: [],
              employeeProfiles: [7, 17].map((n) => ({
                assignmentId: id(n),
                employeeId: id(n + 2),
                ...currentDetails(n).profile,
                skills: [],
                model: {
                  harness: 'dsh',
                  provider: 'codex',
                  model: 'synthetic',
                  reasoningEffort: 'max',
                },
              })),
              employees: [7, 17].map((n) => ({
                id: id(n),
                employeeId: id(n + 2),
                isDefault: n === 7,
                versions: [],
                instances: state.instances.filter(
                  (row) => row.id === id(n) && !row.archivedAt,
                ),
                currentVersion: {
                  id: id(n + 1),
                  manifest: {
                    name: n === 7 ? 'Rice' : flowName,
                    appearance: currentDetails(n).profile.appearance,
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
      if (path === '/api/v1/me/work-automation')
        return route.fulfill(
          json({
            workspaceId: id(4),
            revision: 0,
            settings: defaultWorkAutomation,
            editable: true,
          }),
        );
      if (path === '/api/v1/sessions' && request.method() === 'GET') {
        const target = url.searchParams.get('employeeInstanceId');
        const archived = url.searchParams.get('archived');
        const includeEmployeeHistory =
          url.searchParams.get('includeArchivedEmployeeHistory') === 'true';
        if (options.native || options.zero) {
          expect(url.searchParams.get('entry')).toBe('4.0');
          expect(request.headers()['x-allrice-expected-viewer-id']).toBe(id(5));
        }
        if (archived === 'only') {
          state.archivedSessionReads++;
          if (state.failArchivedSessions)
            return route.fulfill(
              json({ error: { message: '会话读取暂不可用。' } }, 503),
            );
        }
        const samples = options.archiveSamples
          ? [
              '新品上市计划核对',
              '客户交付准备清单',
              '跨部门例会待办与跨项目依赖关系的汇总和确认记录',
              '季度预算审核',
              '品牌素材检查',
              '本周流程异常回顾',
            ].map((title, index) => ({
              ...currentSession(17),
              id: id(40 + index),
              title,
              archivedAt: now,
            }))
          : [];
        const sessions = [
          currentSession(17),
          currentSession(7),
          ...samples,
        ].filter(
          (row) =>
            (!target || row.employeeInstanceId === target) &&
            (archived === 'only'
              ? Boolean(
                  row.archivedAt ||
                  (includeEmployeeHistory &&
                    state.instances.find(
                      (instance) => instance.id === row.employeeInstanceId,
                    )?.archivedAt),
                )
              : archived === 'true' || !row.archivedAt),
        );
        return route.fulfill(
          json({
            sessions,
            nextCursor: null,
            ...(!target
              ? {
                  employeeGroups: [17, 7].flatMap((n) => {
                    const employeeSessions = sessions.filter(
                      (row) => row.employeeInstanceId === id(n),
                    );
                    const first = employeeSessions[0];
                    return first
                      ? [
                          {
                            employeeAssignmentId: first.employeeAssignmentId,
                            employeeInstanceId: first.employeeInstanceId,
                            employeeName: first.employeeName,
                            count: employeeSessions.length,
                          },
                        ]
                      : [];
                  }),
                }
              : {}),
          }),
        );
      }
      const history = /^\/api\/v1\/sessions\/([a-f0-9-]{36})$/.exec(path);
      if (history && request.method() === 'PATCH') {
        const body: unknown = request.postDataJSON();
        if (options.native) {
          expect(url.searchParams.get('entry')).toBe('4.0');
          expect(url.searchParams.get('employeeInstanceId')).toBe(id(17));
          state.sessionWrites.push(body);
          if (body && typeof body === 'object' && 'archived' in body) {
            state.sessionArchived = body.archived === true;
            return route.fulfill(json({ session: currentSession(17) }));
          }
        }
        if (
          !body ||
          typeof body !== 'object' ||
          !('title' in body) ||
          typeof body.title !== 'string'
        )
          return route.fulfill(
            json({ error: { message: 'Invalid title' } }, 400),
          );
        state.sessionTitles.set(history[1]!, body.title);
        return route.fulfill(
          json({ session: currentSession(history[1] === id(1) ? 17 : 7) }),
        );
      }
      if (history && request.method() === 'GET')
        return route.fulfill(
          json({
            history: {
              session: currentSession(history[1] === id(1) ? 17 : 7),
              messages: [
                {
                  id: id(90),
                  role: 'assistant',
                  content: {
                    text:
                      options.withdrawn && history[1] === id(1)
                        ? '撤回员工的旧对话正文'
                        : '原有对话内容继续可读',
                  },
                  runId: null,
                  status: 'completed',
                  createdAt: now,
                },
              ],
              queuedMessages: [],
              contextStatus: {
                percentage: 0,
                pressureTokens: 0,
                thresholdTokens: 40000,
                compactionDue: false,
              },
              nativeContextStatus: null,
            },
          }),
        );
      if (request.method() !== 'GET') state.blockedWrites.push(path);
      return route.fulfill(
        json(
          {
            error: {
              code: 'RESOURCE_NOT_FOUND',
              message: 'Optional fixture service unavailable',
            },
          },
          404,
        ),
      );
    });
    await page.goto(
      `${origin}/?session=${id(options.selectedRice ? 2 : 1)}${options.shared ? '&shared=1' : ''}${options.dark ? '&theme=dark' : ''}${options.native ? '&native=1' : ''}${options.zero ? '&zero=1' : ''}`,
    );
    const openDetails = async (name = flowName) => {
      // Wait for the real workspace and transcript, not an instantaneous
      // visibility sample while the initial shell is still loading.
      await page.getByText('原有对话内容继续可读', { exact: true }).waitFor();
      const sidebar = page.locator('#chat-sidebar');
      const toggle = sidebar.getByRole('button', {
        name: /^(展开|收起)侧边栏$/,
      });
      await toggle.waitFor();
      if ((await toggle.getAttribute('aria-label')) === '展开侧边栏')
        await toggle.click();
      const button = sidebar.getByRole('button', {
        name: `查看${name}详情`,
        exact: true,
      });
      await button.click();
      const dialog = page.getByRole('dialog', {
        name: `${name}员工详情`,
        exact: true,
      });
      await dialog.getByRole('heading', { name: name, exact: true }).waitFor();
      return dialog;
    };
    const begin = async () => {
      const detail = await openDetails();
      await detail
        .getByRole('button', { name: '归档这个员工', exact: true })
        .click();
      const confirm = page.getByRole('dialog', {
        name: `归档“${flowName}”？`,
        exact: true,
      });
      await confirm.waitFor();
      return confirm;
    };
    return {
      page,
      state,
      openDetails,
      begin,
      releaseWrite: writeGate.release,
      releaseSelected: selectedGate.release,
      close: async () => {
        writeGate.release();
        selectedGate.release();
        await page.close();
      },
    };
  }

  it.each([
    [1440, false],
    [1440, true],
    [390, false],
    [390, true],
    [360, false],
    [320, true],
  ] as const)(
    'keeps archive titles readable and their actions within the row (%i, dark=%s)',
    async (width, dark) => {
      const { page, state, close } = await fixture({
        width,
        dark,
        native: true,
        archived: true,
        sessionArchived: true,
        archiveSamples: true,
      });
      try {
        const trigger = page
          .locator('#chat-sidebar')
          .getByRole('button', { name: '查看归档' });
        await trigger.click();
        const dialog = page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        const name = page.getByRole('heading', {
          name: '流程哥',
          exact: true,
        });
        const employeeRow = dialog.locator('article').filter({ has: name });
        await employeeRow.waitFor();
        const longName = page.getByRole('heading', {
          name: '负责跨团队交付跟进的项目进度与风险核对助理',
          exact: true,
        });
        const longRow = dialog.locator('article').filter({ has: longName });
        await longRow.waitFor();
        const longRowFits = await longRow.evaluate((row, stacked) => {
          const name = row.querySelector('h3')!.getBoundingClientRect();
          const actions = [...row.querySelectorAll('button')];
          return actions.every((button) => {
            const bounds = button.getBoundingClientRect();
            return (
              (stacked
                ? bounds.top >= name.bottom
                : bounds.left >= name.right) &&
              bounds.right <= row.getBoundingClientRect().right
            );
          });
        }, width <= 360);
        const suffix = `${width}-${dark ? 'dark' : 'light'}`;
        await page.screenshot({
          path: resolve(evidence, `compact-employees-${suffix}.png`),
          animations: 'disabled',
        });
        const employeeLayout = await employeeRow.evaluate((row) => {
          const heading = row.querySelector('h3')!.getBoundingClientRect();
          const buttons = Array.from(row.querySelectorAll('button'), (button) =>
            button.getBoundingClientRect(),
          );
          return {
            height: row.getBoundingClientRect().height,
            inline: buttons.every(
              (button) =>
                button.left > heading.left &&
                button.bottom > heading.top &&
                button.top < heading.bottom,
            ),
            archiveLabels: [...row.querySelectorAll('span')].filter(
              (span) => span.textContent === '已归档',
            ).length,
          };
        });
        await dialog.getByRole('tab', { name: '对话' }).click();
        const conversation = dialog.locator(
          `[data-row-key="session:${id(1)}"]`,
        );
        await conversation.waitFor();
        const menu = conversation.getByRole('button', {
          name: /^会话.*的操作$/,
        });
        await page.mouse.move(width - 2, 2);
        await page.screenshot({
          path: resolve(evidence, `compact-conversations-${suffix}.png`),
          animations: 'disabled',
        });
        const group = dialog.locator(`[data-row-key="workspace:${id(17)}"]`);
        const groupHeight = (await group.boundingBox())!.height;
        const contentFits = await dialog
          .getByRole('tabpanel', { name: '对话' })
          .evaluate((panel) => {
            const scrollArea = panel.parentElement!;
            return scrollArea.scrollWidth <= scrollArea.clientWidth;
          });
        const measureConversation = (locator: Locator) =>
          locator.evaluate((row) => {
            const bounds = row.getBoundingClientRect();
            const titleNode = row.children[1]!;
            const title = titleNode.getBoundingClientRect();
            const time = row.children[2]!.getBoundingClientRect();
            const action = row.querySelector('button')!.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(titleNode);
            return {
              height: bounds.height,
              inline:
                action.width > 0 &&
                title.right <= time.left &&
                time.right <= action.left &&
                action.right <= bounds.right &&
                action.top >= bounds.top &&
                action.bottom <= bounds.bottom,
              titleFits: [...range.getClientRects()].every(
                (line) =>
                  line.left >= title.left - 0.5 &&
                  line.right <= title.right + 0.5 &&
                  line.top >= bounds.top &&
                  line.bottom <= bounds.bottom,
              ),
              titleLines: range.getClientRects().length,
            };
          });
        const conversationLayout = await measureConversation(conversation);
        const longConversationLayout = await measureConversation(
          dialog.locator(`[data-row-key="session:${id(42)}"]`),
        );
        console.info(
          'archive compact geometry',
          JSON.stringify({
            width,
            dark,
            employeeLayout,
            groupHeight,
            conversationLayout,
          }),
        );
        expect(employeeLayout.archiveLabels).toBe(0);
        expect(employeeLayout.inline).toBe(width > 360);
        expect(employeeLayout.height).toBeLessThanOrEqual(
          width <= 360 ? 76 : 48,
        );
        expect(longRowFits).toBe(true);
        expect(groupHeight).toBeLessThanOrEqual(50);
        expect(conversationLayout.inline).toBe(true);
        expect(conversationLayout.height).toBeLessThanOrEqual(36);
        expect(contentFits).toBe(true);
        expect(longConversationLayout.titleFits).toBe(true);
        expect(longConversationLayout.inline).toBe(true);
        if (width <= 390)
          expect(longConversationLayout.titleLines).toBeGreaterThan(1);
        const neighboringConversation = dialog.locator(
          `[data-row-key="session:${id(40)}"]`,
        );
        await menu.click();
        const [request] = await Promise.all([
          page.waitForRequest(
            (candidate) =>
              candidate.method() === 'PATCH' &&
              new URL(candidate.url()).pathname.startsWith('/api/v1/sessions/'),
          ),
          page.getByRole('menuitem', { name: '恢复对话' }).click(),
        ]);
        expect(new URL(request.url()).pathname).toBe(
          `/api/v1/sessions/${id(1)}`,
        );
        // The conversation has been restored, but its employee remains
        // archived. Keep the row in retained history without the archive badge.
        await expect
          .poll(() => conversation.getAttribute('aria-description'))
          .toBeNull();
        await neighboringConversation.waitFor();
        expect(state.sessionWrites).toEqual([{ archived: false }]);
        await dialog.getByRole('tab', { name: '员工' }).click();
        await employeeRow.getByRole('button', { name: '查看对话' }).click();
        await dialog
          .getByRole('tab', { name: '对话', selected: true })
          .waitFor();
        await conversation.waitFor();
        await neighboringConversation.waitFor();
        const activeTitle = conversation.getByText('保留的员工旧对话', {
          exact: true,
        });
        const archivedTitle = neighboringConversation.getByText(
          '新品上市计划核对',
          { exact: true },
        );
        const titleColor = (title: Locator) =>
          title.evaluate((node) => getComputedStyle(node).color);
        expect(await titleColor(activeTitle)).not.toBe(
          await titleColor(archivedTitle),
        );
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        expect(
          await trigger.evaluate((node) => node === document.activeElement),
        ).toBe(true);
        expect(state.errors).toEqual([]);
      } finally {
        await close();
      }
    },
  );

  it.each([
    [1440, false],
    [1440, true],
    [390, false],
    [390, true],
  ] as const)(
    'wires 4.0 sidebar actions and preserves bottom clearance (%i, dark=%s)',
    async (width, dark) => {
      const { page, state, close } = await fixture({
        width,
        dark,
        native: true,
      });
      try {
        const sidebar = page.locator('#chat-sidebar');
        const row = sidebar.locator(`[data-row-key="session:${id(1)}"]`);
        const menu = () => row.locator('button[aria-label]').last().click();
        await row.hover();
        await menu();
        expect(await page.getByText('置顶对话', { exact: true }).count()).toBe(
          0,
        );
        expect(
          await page.getByText('复制对话编号', { exact: true }).count(),
        ).toBe(0);
        await page.getByText('重命名', { exact: true }).click();
        const rename = page.getByRole('dialog', {
          name: '重命名会话',
          exact: true,
        });
        const titleInput = rename.getByRole('textbox', { name: '会话名称' });
        expect(
          await titleInput.evaluate((node) => node === document.activeElement),
        ).toBe(true);
        await page.screenshot({
          path: resolve(
            evidence,
            `4.0-${width}-${dark ? 'dark' : 'light'}-rename.png`,
          ),
          animations: 'disabled',
        });
        await titleInput.fill('核对完成');
        await titleInput.press('Shift+Escape');
        expect(await rename.isVisible()).toBe(true);
        await titleInput.dispatchEvent('compositionstart');
        await titleInput.press('Escape');
        expect(await rename.isVisible()).toBe(true);
        await titleInput.press('Enter');
        expect(await rename.isVisible()).toBe(true);
        await titleInput.dispatchEvent('compositionend');
        await titleInput.press('Enter');
        expect(await rename.isVisible()).toBe(true);
        await titleInput.press('Enter');
        await rename.waitFor({ state: 'detached' });
        await row.getByText('核对完成', { exact: true }).waitFor();
        expect(
          await row
            .getByRole('button', { name: /^会话.*的操作$/ })
            .evaluate((node) => node === document.activeElement),
        ).toBe(true);
        await row.hover();
        await menu();
        await page.getByText('归档会话', { exact: true }).click();
        await row.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '撤销', exact: true }).click();
        await row.waitFor();
        await row.hover();
        await menu();
        await page.getByText('归档会话', { exact: true }).click();
        await row.waitFor({ state: 'detached' });
        await sidebar.getByRole('button', { name: '查看归档' }).click();
        const archiveDialog = page.getByRole('dialog', { name: '已归档' });
        const employeesTab = archiveDialog.getByRole('tab', {
          name: '员工',
          exact: true,
        });
        const conversationsTab = archiveDialog.getByRole('tab', {
          name: '对话',
          exact: true,
        });
        await employeesTab.focus();
        await page.keyboard.press('ArrowLeft');
        await expect
          .poll(() => conversationsTab.getAttribute('aria-selected'))
          .toBe('true');
        await page.keyboard.press('ArrowRight');
        await expect
          .poll(() => employeesTab.getAttribute('aria-selected'))
          .toBe('true');
        await page.keyboard.press('ArrowLeft');
        await page.screenshot({
          path: resolve(
            evidence,
            `4.0-${width}-${dark ? 'dark' : 'light'}-archive.png`,
          ),
          animations: 'disabled',
        });
        const archivedRow = page
          .getByRole('dialog', { name: '已归档' })
          .locator(`[data-row-key="session:${id(1)}"]`);
        await archivedRow.hover();
        await archivedRow.locator('button[aria-label]').last().click();
        await page.getByText('恢复对话', { exact: true }).click();
        await archivedRow.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '关闭归档' }).click();
        await sidebar.getByRole('button', { name: '查看流程哥详情' }).click();
        const details = page.getByRole('dialog', { name: '流程哥员工详情' });
        const archive = details.getByRole('button', { name: '归档这个员工' });
        await archive.waitFor();
        expect(
          await details.getByText('本人 Workflow', { exact: true }).count(),
        ).toBe(0);
        expect(
          await details.getByRole('region', { name: '工作场景与内容' }).count(),
        ).toBe(0);
        const clearance = await archive.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          const dialog = button
            .closest('[role=dialog]')!
            .getBoundingClientRect();
          return {
            bottom: Math.min(innerHeight, dialog.bottom) - rect.bottom,
            top: rect.top - dialog.top,
            height: rect.height,
          };
        });
        expect(clearance.height).toBeGreaterThanOrEqual(32);
        expect(
          await archive.evaluate(
            (node) => getComputedStyle(node, '::before').height,
          ),
        ).toBe('32px');
        expect(clearance.bottom).toBeGreaterThanOrEqual(16);
        expect(clearance.top).toBeGreaterThanOrEqual(0);
        await page.screenshot({
          path: resolve(
            evidence,
            `4.0-${width}-${dark ? 'dark' : 'light'}-details.png`,
          ),
          animations: 'disabled',
        });
        await details.getByRole('button', { name: /编辑/ }).click();
        const edit = page.getByRole('dialog', { name: '编辑人设' });
        await edit.waitFor();
        await page.screenshot({
          path: resolve(
            evidence,
            `4.0-${width}-${dark ? 'dark' : 'light'}-edit.png`,
          ),
          animations: 'disabled',
        });

        await edit.getByLabel('名字', { exact: true }).fill('财务专员');
        await edit.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByRole('dialog', { name: '财务专员员工详情' }).waitFor();
        expect(state.instances[1]).toMatchObject({
          revision: 3,
          profile: { name: '财务专员' },
        });
        expect(state.unsupported).toEqual([]);
        expect(state.sessionWrites).toEqual([
          { title: '核对完成' },
          { archived: true },
          { archived: false },
          { archived: true },
          { archived: false },
        ]);
        expect(state.errors).toEqual([]);
      } finally {
        await close();
      }
    },
    60_000,
  );
  it('restores the last employee from the 4.0 no-active-employee page', async () => {
    const { page, state, close } = await fixture({
      zero: true,
      archived: true,
      paginate: true,
    });
    try {
      state.instances[0]!.archivedAt = now;
      state.withdrawnInstanceIds.add(id(7));
      await page.route('**/chatflow/4.0?**', (route) =>
        route.fulfill({ body: 'Entry rechecked' }),
      );
      await page.getByRole('button', { name: '查看归档' }).click();
      const dialog = page.getByRole('dialog', { name: '已归档', exact: true });
      await dialog
        .getByRole('heading', { name: '流程哥', exact: true })
        .waitFor();
      expect(state.historyReads).toContain(id(7));
      expect(
        await dialog
          .getByRole('heading', { name: 'Rice', exact: true })
          .count(),
      ).toBe(0);
      const restore = dialog.getByRole('button', {
        name: '恢复员工',
        exact: true,
      });
      expect(await restore.count()).toBe(1);
      await restore.click();
      await page.waitForURL(
        (url) =>
          url.pathname === '/chatflow/4.0' &&
          url.searchParams.get('employeeInstanceId') === state.instances[1]?.id,
      );
      expect(state.instances[1]).toMatchObject({
        archivedAt: null,
        revision: 3,
      });
      expect(state.writes).toHaveLength(1);
      expect(state.writes[0]?.path).toBe(
        `/api/v1/employee-instances/${id(17)}/lifecycle`,
      );
    } finally {
      await close();
    }
  });

  it('uses authoritative capability and never offers owner archive in shared details or Rice', async () => {
    for (const options of [{ cannotArchive: true }, { shared: true }]) {
      const f = await fixture(options);
      try {
        const detail = options.shared
          ? f.page.getByRole('dialog')
          : await f.openDetails();
        await detail.getByText('流程哥', { exact: true }).first().waitFor();
        expect(
          await detail
            .getByRole('button', { name: '归档这个员工', exact: true })
            .count(),
        ).toBe(0);
        if (!options.shared) {
          await detail
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          const rice = await f.openDetails('Rice');
          expect(
            await rice
              .getByRole('button', { name: '归档这个员工', exact: true })
              .count(),
          ).toBe(0);
        }
        expect(f.state.writes).toEqual([]);
      } finally {
        await f.close();
      }
    }
  });

  it.each([1440, 390])(
    'archives with no duplicate close, preserves draft on cancel and restores current persona at width %s',
    async (width) => {
      const f = await fixture({ width });
      try {
        const composer = f.page.getByRole('textbox', {
          name: '给 流程哥 的消息',
          exact: true,
        });
        await composer.fill('仍需保留的草稿');
        for (const exit of ['Escape', '取消', '关闭', '遮罩']) {
          const confirm = await f.begin();
          expect(
            await confirm
              .getByRole('button', { name: '关闭', exact: true })
              .count(),
          ).toBe(1);
          if (exit === 'Escape') await f.page.keyboard.press('Escape');
          else if (exit === '取消')
            await confirm
              .getByRole('button', { name: '取消', exact: true })
              .click();
          else if (exit === '关闭')
            await confirm
              .getByRole('button', { name: '关闭', exact: true })
              .click();
          else await f.page.mouse.click(2, 2);
          const returned = f.page.getByRole('dialog', {
            name: '流程哥员工详情',
            exact: true,
          });
          await returned.waitFor();
          expect(f.state.writes, `exit=${exit}`).toEqual([]);
          expect(
            await returned.evaluate((node) =>
              node.contains(document.activeElement),
            ),
            `exit=${exit} must return focus inside the same employee`,
          ).toBe(true);
          await returned
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          expect(await composer.inputValue(), `exit=${exit}`).toBe(
            '仍需保留的草稿',
          );
        }
        const confirm = await f.begin();
        const card = await confirm.evaluate((node) => ({
          x: node.getBoundingClientRect().x,
          width: node.getBoundingClientRect().width,
          height: node.getBoundingClientRect().height,
          radius: getComputedStyle(node).borderRadius,
          font: getComputedStyle(node.querySelector('h2')!).fontSize,
          line: getComputedStyle(node.querySelector('h2')!).lineHeight,
        }));
        expect(card.font).toBe('20px');
        expect(card.line).toBe('28px');
        if (width === 390) await expectMobileConfirmation(confirm);
        await confirm.screenshot({
          path: resolve(evidence, `archive-confirm-${width}.png`),
        });
        await confirm
          .getByRole('button', { name: '归档', exact: true })
          .click();
        const archived = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        await archived.getByText('流程哥', { exact: true }).waitFor();
        if (width === 390) await expectMobileRoot(archived);
        expect(
          await f.page
            .locator('#chat-sidebar')
            .getByRole('button', { name: /查看流程哥.*详情/ })
            .count(),
        ).toBe(0);
        expect(await archived.locator('footer').count()).toBe(0);
        await archived.screenshot({
          path: resolve(evidence, `archive-employees-${width}.png`),
        });
        const before = structuredClone(f.state.instances[1]!.profile);
        await archived
          .getByRole('button', { name: '恢复员工', exact: true })
          .click();
        await expect.poll(() => f.state.writes.length).toBe(2);
        const restore = f.state.writes[1]!.body;
        expect(restore.operation).toBe('restore');
        expect(restore.expectedRevision).toBe(3);
        if (restore.operation !== 'restore')
          throw Error('Expected restore request');
        expect(restore.sourceRevision).toBe(3);
        expect(f.state.instances[1]!.profile).toEqual(before);
        await expect
          .poll(() =>
            archived
              .getByText('当前没有可恢复的已归档员工', { exact: true })
              .count(),
          )
          .toBe(1);
        expect(f.state.blockedWrites).toEqual([]);
        expect(f.state.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('keeps the confirmation and target while the archive request is pending', async () => {
    const f = await fixture({ holdWrite: true });
    try {
      const confirm = await f.begin();
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await expect.poll(() => f.state.writes.length).toBe(1);
      await f.page.keyboard.press('Escape');
      expect(await confirm.isVisible()).toBe(true);
      expect(
        await confirm
          .getByRole('button', { name: '取消', exact: true })
          .isDisabled(),
      ).toBe(true);
      f.releaseWrite();
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .waitFor();
    } finally {
      await f.close();
    }
  });

  it('reads back a rejected archive before showing the approved failure and keeps the row active', async () => {
    const f = await fixture();
    try {
      f.state.failWrite = true;
      const confirm = await f.begin();
      const initialReads = f.state.selectedReads;
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await confirm
        .getByText('归档失败，员工尚未归档。请重试。', { exact: true })
        .waitFor();
      expect(f.state.selectedReads).toBeGreaterThan(initialReads);
      expect(f.state.instances[1]!.archivedAt).toBeNull();
      expect(
        await f.page
          .getByRole('dialog', { name: '已归档', exact: true })
          .count(),
      ).toBe(0);
    } finally {
      await f.close();
    }
  });

  it('uses current archivedAt across mixed history pages and keeps unarchived old conversations read-only', async () => {
    const f = await fixture({ archived: true, paginate: true });
    try {
      await f.page
        .getByText('AI 员工已归档，可以查看历史；恢复后才能继续工作。', {
          exact: true,
        })
        .waitFor();
      expect(
        await f.page.getByText('原有对话内容继续可读', { exact: true }).count(),
      ).toBe(1);
      expect(
        await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
      ).toBe(0);
      expect(f.state.historyReads).toContain(id(7));
      expect(
        await f.page
          .locator('#chat-sidebar')
          .getByText('流程哥', { exact: true })
          .count(),
      ).toBe(0);
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .last()
        .click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog
        .getByRole('button', { name: '查看对话', exact: true })
        .click();
      await dialog.getByText('保留的员工旧对话', { exact: true }).waitFor();
      expect(f.state.writes).toEqual([]);
      expect(f.state.blockedWrites).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('reconciles a lost receipt by current read instead of reporting a false failure', async () => {
    const f = await fixture();
    try {
      f.state.dropReceipt = true;
      const confirm = await f.begin();
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .getByText('流程哥', { exact: true })
        .waitFor();
      expect(f.state.writes.length).toBe(1);
      expect(
        await f.page
          .getByText('归档失败，员工尚未归档。请重试。', { exact: true })
          .count(),
      ).toBe(0);
    } finally {
      await f.close();
    }
  });

  it.each([200, 503, 'network', 'history-503'] as const)(
    'keeps the same editable composer, draft and focus while a return to the tab revalidates the employee: %s',
    async (result) => {
      const f = await fixture();
      const refresh = gate();
      try {
        const input = f.page.getByRole('textbox', {
          name: '给 流程哥 的消息',
          exact: true,
        });
        await input.fill('尚未发送的草稿');
        const original = await input.elementHandle();
        if (!original) throw new Error('Missing real composer textarea');
        const reads = f.state.selectedReads;
        f.state.heldSelected = refresh.promise;
        f.state.failReadback = result === 503;
        f.state.dropReadback = result === 'network';
        f.state.historyStatus = result === 'history-503' ? 503 : 200;
        const response =
          result === 'network'
            ? f.page.waitForEvent('requestfailed', {
                predicate: (request) =>
                  new URL(request.url()).pathname ===
                  `/api/v1/employee-instances/${id(17)}`,
              })
            : result === 'history-503'
              ? f.page.waitForResponse(
                  (reply) =>
                    reply.status() === 503 &&
                    new URL(reply.url()).pathname ===
                      '/api/v1/employee-instances',
                )
              : f.page.waitForResponse(
                  (reply) =>
                    new URL(reply.url()).pathname ===
                    `/api/v1/employee-instances/${id(17)}`,
                );
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect.poll(() => f.state.selectedReads).toBeGreaterThan(reads);
        await f.page.keyboard.type('，继续输入');
        await f.page.evaluate(() =>
          document.dispatchEvent(new Event('visibilitychange')),
        );
        expect(
          await original.evaluate(
            (node) => node.isConnected && document.activeElement === node,
          ),
        ).toBe(true);
        expect(await input.isEditable()).toBe(true);
        expect(await input.inputValue()).toBe('尚未发送的草稿，继续输入');
        expect(
          await f.page.getByText('正在读取…', { exact: true }).count(),
        ).toBe(0);
        refresh.release();
        await response;
        await f.page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        await f.page.keyboard.type('，刷新后继续');
        expect(await input.inputValue()).toBe(
          '尚未发送的草稿，继续输入，刷新后继续',
        );
        expect(
          await original.evaluate(
            (node) => node.isConnected && document.activeElement === node,
          ),
        ).toBe(true);
        expect(f.state.writes).toEqual([]);
        expect(f.state.blockedWrites).toEqual([]);
        expect(f.state.errors).toEqual([]);
      } finally {
        refresh.release();
        await f.close();
      }
    },
  );

  it('protects the first unknown employee and a newly selected employee until each read completes', async () => {
    const f = await fixture({ holdSelected: true });
    const switched = gate();
    try {
      const loading = f.page.getByText('正在读取…', { exact: true });
      await loading.waitFor();
      expect(
        await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
      ).toBe(0);
      f.state.failReadback = true;
      f.releaseSelected();
      await f.page
        .getByRole('alert')
        .getByText('读取暂不可用。', { exact: true })
        .waitFor();
      expect(
        await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
      ).toBe(0);
      f.state.failReadback = false;
      await f.page.getByRole('button', { name: '重试', exact: true }).click();
      await f.page
        .getByRole('textbox', { name: '给 流程哥 的消息', exact: true })
        .waitFor();
      f.state.heldSelected = switched.promise;
      f.state.heldSelectedId = id(7);
      const rice = f.page.locator(`[data-row-key="workspace:${id(7)}"]`);
      if ((await rice.getAttribute('aria-expanded')) !== 'true')
        await rice.click();
      await f.page.locator(`[data-row-key="session:${id(2)}"]`).click();
      await loading.waitFor();
      expect(
        await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
      ).toBe(0);
      switched.release();
      await f.page
        .getByRole('textbox', { name: '给 Rice 的消息', exact: true })
        .waitFor();
      expect(f.state.writes).toEqual([]);
      expect(f.state.errors).toEqual([]);
    } finally {
      switched.release();
      await f.close();
    }
  });

  it('keeps a known archived employee read-only during revalidation and applies the next confirmed lifecycle', async () => {
    const f = await fixture({ archived: true });
    const refresh = gate();
    try {
      const archived = f.page.getByText(
        'AI 员工已归档，可以查看历史；恢复后才能继续工作。',
        { exact: true },
      );
      await archived.waitFor();
      const reads = f.state.selectedReads;
      f.state.heldSelected = refresh.promise;
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect.poll(() => f.state.selectedReads).toBeGreaterThan(reads);
      expect(await archived.isVisible()).toBe(true);
      expect(
        await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
      ).toBe(0);
      refresh.release();
      f.state.heldSelected = null;
      f.state.instances[1]!.revision++;
      f.state.instances[1]!.archivedAt = null;
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await f.page
        .getByRole('textbox', { name: '给 流程哥 的消息', exact: true })
        .waitFor();
      f.state.instances[1]!.revision++;
      f.state.instances[1]!.archivedAt = now;
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await archived.waitFor();
      expect(
        await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
      ).toBe(0);
      expect(f.state.writes).toEqual([]);
      expect(f.state.errors).toEqual([]);
    } finally {
      refresh.release();
      await f.close();
    }
  });

  it('uses a confirmed restore immediately even when the following background read is unavailable', async () => {
    const f = await fixture({ archived: true });
    try {
      await f.page
        .getByText('AI 员工已归档，可以查看历史；恢复后才能继续工作。', {
          exact: true,
        })
        .waitFor();
      f.state.failAfterActiveRead = true;
      const failure = f.page.waitForResponse(
        (response) =>
          response.status() === 503 &&
          new URL(response.url()).pathname ===
            `/api/v1/employee-instances/${id(17)}`,
      );
      await f.page
        .getByRole('button', { name: '恢复员工', exact: true })
        .click();
      await failure;
      await f.page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      const input = f.page.getByRole('textbox', {
        name: '给 流程哥 的消息',
        exact: true,
      });
      await input.fill('恢复后继续工作');
      expect(await input.isEditable()).toBe(true);
      expect(f.state.instances[1]!.archivedAt).toBeNull();
      expect(f.state.writes.map((write) => write.body.operation)).toEqual([
        'restore',
      ]);
      expect(await f.page.getByRole('alert').count()).toBe(0);
      expect(f.state.blockedWrites).toEqual([]);
      expect(f.state.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each(['selected', 'history'] as const)(
    'redirects an expired login when a refreshed %s read returns HTTP 401',
    async (source) => {
      const f = await fixture();
      try {
        await f.page
          .getByRole('textbox', { name: '给 流程哥 的消息', exact: true })
          .fill('保留的草稿');
        await f.page.route(`${origin}/login?next=/chatflow`, (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><title>Login destination</title>',
          }),
        );
        if (source === 'selected') f.state.readbackStatus = 401;
        else f.state.historyStatus = 401;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await f.page.waitForURL(`${origin}/login?next=/chatflow`);
        expect(
          await f.page.getByRole('textbox', { name: /给.*的消息/ }).count(),
        ).toBe(0);
        expect(f.state.writes).toEqual([]);
        expect(f.state.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each(
    [403, 404].flatMap((status) =>
      (['list-first', 'selected-first'] as const).flatMap((order) =>
        ([503, 'network'] as const).map((failure) => ({
          status,
          order,
          failure,
        })),
      ),
    ),
  )(
    'keeps scope HTTP $status denial authoritative with $failure detail failure ($order), then recovers',
    async ({ status, order, failure }) => {
      const f = await fixture();
      const history = gate(),
        selected = gate(),
        retry = gate();
      try {
        const input = f.page.getByRole('textbox', {
          name: '给 流程哥 的消息',
          exact: true,
        });
        await input.fill('权限恢复前保留的草稿');
        const reads = f.state.selectedReads,
          lists = f.state.historyReads.length;
        f.state.historyStatus = status;
        f.state.heldHistory = history.promise;
        f.state.heldSelected = selected.promise;
        f.state.failReadback = failure === 503;
        f.state.dropReadback = failure === 'network';
        const detailDone =
          failure === 'network'
            ? f.page.waitForEvent('requestfailed', {
                predicate: (request) =>
                  new URL(request.url()).pathname ===
                  `/api/v1/employee-instances/${id(17)}`,
              })
            : f.page.waitForResponse(
                (response) =>
                  response.status() === 503 &&
                  new URL(response.url()).pathname ===
                    `/api/v1/employee-instances/${id(17)}`,
              );
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect.poll(() => f.state.selectedReads).toBeGreaterThan(reads);
        await expect
          .poll(() => f.state.historyReads.length)
          .toBeGreaterThan(lists);
        const denied = f.page
          .getByRole('alert')
          .getByText('归档列表读取失败，请重试。', { exact: true });
        if (order === 'selected-first') {
          selected.release();
          await detailDone;
          expect(await input.isEditable()).toBe(true);
          expect(await input.inputValue()).toBe('权限恢复前保留的草稿');
        }
        history.release();
        await denied.waitFor();
        expect(await input.count()).toBe(0);
        if (order === 'list-first') {
          selected.release();
          await detailDone;
        }
        f.state.heldHistory = retry.promise;
        f.state.heldSelected = null;
        f.state.historyStatus = 503;
        f.state.failReadback = false;
        f.state.dropReadback = false;
        const retriedLists = f.state.historyReads.length;
        const success = f.page.waitForResponse(
          (response) =>
            response.status() === 200 &&
            new URL(response.url()).pathname ===
              `/api/v1/employee-instances/${id(17)}`,
        );
        await f.page.getByRole('button', { name: '重试', exact: true }).click();
        await success;
        await expect
          .poll(() => f.state.historyReads.length)
          .toBeGreaterThan(retriedLists);
        expect(await denied.isVisible()).toBe(true);
        expect(await input.count()).toBe(0);
        const unavailable = f.page.waitForResponse(
          (response) =>
            response.status() === 503 &&
            new URL(response.url()).pathname === '/api/v1/employee-instances',
        );
        retry.release();
        await unavailable;
        await f.page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        expect(await denied.isVisible()).toBe(true);
        expect(await input.count()).toBe(0);
        f.state.heldHistory = null;
        f.state.historyStatus = 200;
        await f.page.getByRole('button', { name: '重试', exact: true }).click();
        await input.waitFor();
        expect(await input.isEditable()).toBe(true);
        expect(await input.inputValue()).toBe('权限恢复前保留的草稿');
        expect(f.state.writes).toEqual([]);
        expect(f.state.blockedWrites).toEqual([]);
        expect(f.state.errors).toEqual([]);
      } finally {
        history.release();
        selected.release();
        retry.release();
        await f.close();
      }
    },
  );

  it.each([403, 404])(
    'fails closed when a refreshed employee read returns HTTP %s and permits a successful retry',
    async (status) => {
      const f = await fixture();
      try {
        const input = f.page.getByRole('textbox', {
          name: '给 流程哥 的消息',
          exact: true,
        });
        await input.fill('保留的草稿');
        f.state.readbackStatus = status;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await f.page
          .getByRole('alert')
          .getByText('没有访问权限。', {
            exact: true,
          })
          .waitFor();
        expect(await input.count()).toBe(0);
        f.state.readbackStatus = 200;
        await f.page.getByRole('button', { name: '重试', exact: true }).click();
        await input.waitFor();
        expect(await input.inputValue()).toBe('保留的草稿');
        expect(f.state.writes).toEqual([]);
        expect(f.state.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each(
    [403, 404].flatMap((status) =>
      (['selected', 'history'] as const).map((source) => ({ status, source })),
    ),
  )(
    'keeps editing blocked when an older restore readback arrives after $source HTTP $status rejection',
    async ({ status, source }) => {
      const f = await fixture({ archived: true });
      const readback = gate(),
        refresh = gate();
      try {
        await f.page
          .getByText('AI 员工已归档，可以查看历史；恢复后才能继续工作。', {
            exact: true,
          })
          .waitFor();
        const reads = f.state.selectedReads;
        f.state.heldSelected = readback.promise;
        f.state.holdActiveSelectedOnly = true;
        await f.page
          .getByRole('button', { name: '恢复员工', exact: true })
          .click();
        await expect
          .poll(() => f.state.selectedReads)
          .toBeGreaterThan(reads + 1);
        f.state.heldSelected = null;
        if (source === 'selected') f.state.readbackStatus = status;
        else f.state.historyStatus = status;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        const denied = f.page
          .getByRole('alert')
          .getByText(
            source === 'selected'
              ? '没有访问权限。'
              : '归档列表读取失败，请重试。',
            { exact: true },
          );
        await denied.waitFor();
        const input = f.page.getByRole('textbox', {
          name: '给 流程哥 的消息',
          exact: true,
        });
        expect(await input.count()).toBe(0);

        const deniedReads = f.state.selectedReads;
        f.state.readbackStatus = 200;
        f.state.failAfterActiveRead = true;
        f.state.heldSelected = refresh.promise;
        f.state.heldHistory = refresh.promise;
        if (source === 'history') f.state.historyStatus = 503;
        const lateRead = f.page.waitForResponse(
          (response) =>
            response.status() === 200 &&
            new URL(response.url()).pathname ===
              `/api/v1/employee-instances/${id(17)}`,
        );
        readback.release();
        await lateRead;
        await expect
          .poll(() => f.state.selectedReads)
          .toBeGreaterThan(deniedReads);
        await f.page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        expect(await denied.isVisible()).toBe(true);
        expect(await input.count()).toBe(0);

        const failure = f.page.waitForResponse(
          (response) =>
            response.status() === 503 &&
            new URL(response.url()).pathname ===
              `/api/v1/employee-instances/${id(17)}`,
        );
        refresh.release();
        await failure;
        await f.page
          .getByRole('alert')
          .getByText(
            source === 'selected'
              ? '读取暂不可用。'
              : '归档列表读取失败，请重试。',
            { exact: true },
          )
          .waitFor();
        expect(await input.count()).toBe(0);
        f.state.heldSelected = null;
        f.state.heldHistory = null;
        f.state.historyStatus = 200;
        f.state.failReadback = false;
        f.state.failAfterActiveRead = false;
        await f.page.getByRole('button', { name: '重试', exact: true }).click();
        await input.waitFor();
        expect(await input.isEditable()).toBe(true);
        expect(f.state.writes.map((write) => write.body.operation)).toEqual([
          'restore',
        ]);
        expect(f.state.blockedWrites).toEqual([]);
        expect(f.state.errors).toEqual([]);
      } finally {
        readback.release();
        refresh.release();
        await f.close();
      }
    },
  );

  it('drops a late current-instance read after selecting another employee', async () => {
    const f = await fixture({ holdSelected: true });
    try {
      await expect.poll(() => f.state.selectedReads).toBeGreaterThan(0);
      const rice = f.page.locator(`[data-row-key="workspace:${id(7)}"]`);
      if ((await rice.getAttribute('aria-expanded')) !== 'true')
        await rice.click();
      await f.page.locator(`[data-row-key="session:${id(2)}"]`).click();
      f.releaseSelected();
      await f.page
        .getByRole('textbox', { name: '给 Rice 的消息', exact: true })
        .waitFor();
      expect(
        await f.page
          .getByText('AI 员工已归档，可以查看历史；恢复后才能继续工作。', {
            exact: true,
          })
          .count(),
      ).toBe(0);
      expect(f.state.writes).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('reuses the same requestId after a genuinely unconfirmed write without claiming failure', async () => {
    const f = await fixture();
    try {
      const confirm = await f.begin();
      f.state.dropReceipt = true;
      f.state.failReadback = true;
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await confirm
        .getByRole('button', { name: '重试', exact: true })
        .waitFor();
      expect(
        await confirm
          .getByText('归档失败，员工尚未归档。请重试。', { exact: true })
          .count(),
      ).toBe(0);
      f.state.failReadback = false;
      await confirm.getByRole('button', { name: '重试', exact: true }).click();
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .waitFor();
      expect(f.state.writes.length).toBe(2);
      expect(f.state.writes[1]!.body).toEqual(f.state.writes[0]!.body);
    } finally {
      await f.close();
    }
  });

  it('keeps an employee archived after a rejected restore and reads the current revision on retry', async () => {
    const f = await fixture({ archived: true });
    try {
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .last()
        .click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      f.state.failWrite = true;
      await dialog
        .getByRole('button', { name: '恢复员工', exact: true })
        .click();
      await dialog
        .getByText('恢复失败，员工仍处于归档状态。请重试。', { exact: true })
        .waitFor();
      expect(f.state.instances[1]!.archivedAt).toBe(now);
      f.state.failWrite = false;
      await dialog
        .getByRole('button', { name: '恢复员工', exact: true })
        .click();
      await expect
        .poll(() =>
          dialog
            .getByText('当前没有可恢复的已归档员工', { exact: true })
            .count(),
        )
        .toBe(1);
      expect(f.state.blockedWrites).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each(['withdrawn', 'quota'] as const)(
    'removes a restore option rejected by %s while keeping its history readable',
    async (reason) => {
      const f = await fixture({ archived: true });
      try {
        await f.page
          .getByRole('button', { name: '查看归档', exact: true })
          .last()
          .click();
        const dialog = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        const restore = dialog.getByRole('button', {
          name: '恢复员工',
          exact: true,
        });
        await restore.waitFor();
        if (reason === 'withdrawn') f.state.withdrawnInstanceIds.add(id(17));
        else f.state.restoreQuotaFull = true;
        const rejection = f.page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
            `/api/v1/employee-instances/${id(17)}/lifecycle`,
        );
        const reads = f.state.selectedReads;
        await restore.click();
        expect((await rejection).status()).toBe(
          reason === 'withdrawn' ? 403 : 409,
        );
        await dialog
          .getByText('当前没有可恢复的已归档员工', { exact: true })
          .waitFor();
        expect(await restore.count()).toBe(0);
        expect(
          await dialog
            .getByText('恢复失败，员工仍处于归档状态。请重试。')
            .count(),
        ).toBe(0);
        expect(f.state.selectedReads).toBeGreaterThanOrEqual(reads + 2);
        expect(f.state.writes).toHaveLength(1);
        expect(f.state.instances[1]!.archivedAt).toBe(now);
        await dialog.getByRole('button', { name: '关闭归档' }).click();
        await f.page
          .getByText('原有对话内容继续可读', { exact: true })
          .waitFor();
        expect(
          await f.page
            .getByRole('button', { name: '恢复员工', exact: true })
            .count(),
        ).toBe(0);
      } finally {
        await f.close();
      }
    },
  );

  it('keeps history readable while clearing the restore action during revalidation', async () => {
    const f = await fixture({ archived: true });
    const history = gate();
    try {
      const contents = f.page.getByText('原有对话内容继续可读', {
        exact: true,
      });
      const restore = f.page.getByRole('button', {
        name: '恢复员工',
        exact: true,
      });
      await restore.waitFor();
      const lists = f.state.historyReads.length;
      f.state.heldHistory = history.promise;
      f.state.withdrawnInstanceIds.add(id(17));
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect
        .poll(() => f.state.historyReads.length)
        .toBeGreaterThan(lists);
      await restore.waitFor({ state: 'hidden' });
      expect(await contents.isVisible()).toBe(true);
      history.release();
      await f.page.getByRole('button', { name: '查看归档' }).last().click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog
        .getByText('当前没有可恢复的已归档员工', { exact: true })
        .waitFor();
      expect(f.state.writes).toEqual([]);
    } finally {
      history.release();
      await f.close();
    }
  });

  it('reopens a withdrawn employee’s unarchived conversation from a different employee', async () => {
    const f = await fixture({
      archived: true,
      selectedRice: true,
      withdrawn: true,
    });
    try {
      await f.page.getByRole('button', { name: '查看归档' }).last().click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog
        .getByText('当前没有可恢复的已归档员工', { exact: true })
        .waitFor();
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      const group = dialog.locator(`[data-row-key="workspace:${id(17)}"]`);
      await group.waitFor();
      if ((await group.getAttribute('aria-expanded')) === 'false')
        await group.click();
      expect(
        await dialog.getByText('Rice 的工作', { exact: true }).count(),
      ).toBe(0);
      const row = dialog.locator(`[data-row-key="session:${id(1)}"]`);
      const actions = row.getByRole('button', { name: /^会话.*的操作$/ });
      const menu = f.page.getByRole('menu');
      await actions.click();
      await menu.waitFor();
      expect(await f.page.getByRole('menuitem').allTextContents()).toEqual([
        '复制对话编号',
      ]);
      await f.page.keyboard.press('Shift+Escape');
      expect(await menu.isVisible()).toBe(true);
      expect(await dialog.isVisible()).toBe(true);
      expect(
        await actions.evaluate((button) => {
          const event = new KeyboardEvent('keydown', {
            key: 'Escape',
            keyCode: 229,
            bubbles: true,
            cancelable: true,
          });
          button.dispatchEvent(event);
          return event.keyCode;
        }),
      ).toBe(229);
      expect(await menu.isVisible()).toBe(true);
      expect(await dialog.isVisible()).toBe(true);
      await actions.evaluate((button) => {
        // Capture-only composition reproduces the late closing key after
        // Base UI's bubbling composition gate has yielded to the DSH guard.
        button.dispatchEvent(new CompositionEvent('compositionstart'));
        button.dispatchEvent(new CompositionEvent('compositionend'));
        button.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(await menu.isVisible()).toBe(true);
      expect(await dialog.isVisible()).toBe(true);
      await f.page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      expect(await dialog.isVisible()).toBe(true);
      await actions.click();
      await menu.waitFor();
      await f.page.keyboard.press('ArrowDown');
      await expect
        .poll(() =>
          f.page
            .getByRole('menuitem')
            .evaluate((node) => node === document.activeElement),
        )
        .toBe(true);
      await f.page.keyboard.press('Escape');
      await f.page.getByRole('menuitem').waitFor({ state: 'hidden' });
      expect(await dialog.isVisible()).toBe(true);
      await row.getByText('保留的员工旧对话', { exact: true }).click();
      await f.page.getByText('撤回员工的旧对话正文', { exact: true }).waitFor();
      await f.page
        .getByText('AI 员工已归档，可以查看历史；恢复后才能继续工作。')
        .waitFor();
      expect(await dialog.count()).toBe(0);
      expect(
        await f.page
          .getByRole('button', { name: '恢复员工', exact: true })
          .count(),
      ).toBe(0);
      expect(f.state.writes).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('hands rename keyboard ownership back to the same archive page after Escape and save', async () => {
    const f = await fixture({ sessionArchived: true });
    try {
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .last()
        .click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
        includeHidden: true,
      });
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      const row = dialog.locator(`[data-row-key="session:${id(1)}"]`);
      const openRename = async () => {
        await row.hover();
        await row.getByRole('button', { name: /^会话.*的操作$/ }).click();
        await f.page
          .getByRole('menuitem', { name: '重命名', exact: true })
          .click();
        const rename = f.page.getByRole('dialog', {
          name: '重命名会话',
          exact: true,
        });
        await rename
          .getByRole('textbox', { name: '会话名称', exact: true })
          .waitFor();
        return rename;
      };
      let rename = await openRename();
      expect(await dialog.count()).toBe(1);
      const input = rename.getByRole('textbox', {
        name: '会话名称',
        exact: true,
      });
      expect(
        await input.evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await f.page.keyboard.press('Tab');
      expect(
        await rename
          .getByRole('button', { name: '取消', exact: true })
          .evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await f.page.keyboard.press('Shift+Tab');
      expect(
        await input.evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await f.page.keyboard.press('Shift+Tab');
      expect(
        await rename
          .getByRole('button', { name: '关闭', exact: true })
          .evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await f.page.keyboard.press('Shift+Tab');
      await expect
        .poll(() =>
          rename
            .getByRole('button', { name: '保存', exact: true })
            .evaluate((node) => node === document.activeElement),
        )
        .toBe(true);
      await f.page.keyboard.press('Escape');
      await dialog.getByRole('tab', { name: '对话', selected: true }).waitFor();
      expect(await rename.count()).toBe(0);
      expect(
        await dialog.evaluate((node) => node.contains(document.activeElement)),
      ).toBe(true);
      await row.getByText('保留的员工旧对话', { exact: true }).waitFor();
      rename = await openRename();
      await rename
        .getByRole('textbox', { name: '会话名称', exact: true })
        .fill('改名后的旧对话');
      await rename.getByRole('button', { name: '保存', exact: true }).click();
      await rename.waitFor({ state: 'detached' });
      await row.getByText('改名后的旧对话', { exact: true }).waitFor();
      expect(
        await dialog.getByRole('tab', { name: '对话', selected: true }).count(),
      ).toBe(1);
      expect(
        await dialog.evaluate((node) => node.contains(document.activeElement)),
      ).toBe(true);
      expect(f.state.sessionTitles.get(id(1))).toBe('改名后的旧对话');
      expect(f.state.writes).toEqual([]);
      expect(f.state.blockedWrites).toEqual([]);
      expect(f.state.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([false, true])(
    'retries failed archived conversation reads without claiming empty or losing retained rows: retained=%s',
    async (retained) => {
      const f = await fixture({
        sessionArchived: true,
        failArchivedSessions: !retained,
        selectedRice: true,
      });
      try {
        await f.page
          .getByRole('button', { name: '查看归档', exact: true })
          .last()
          .click();
        const dialog = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        await dialog.getByRole('tab', { name: '对话', exact: true }).click();
        const title = dialog.getByText('保留的员工旧对话', { exact: true });
        const showFlowRow = async () => {
          const group = dialog.locator(
            `[role="treeitem"][data-row-key="workspace:${id(17)}"]`,
          );
          await group.waitFor();
          const expanded = await group.getAttribute('aria-expanded');
          expect(expanded).toMatch(/^(true|false)$/);
          if (expanded === 'false') await group.click();
          await expect
            .poll(() => group.getAttribute('aria-expanded'))
            .toBe('true');
          await title.waitFor();
        };
        if (retained) {
          await showFlowRow();
          f.state.failArchivedSessions = true;
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        }
        await dialog
          .getByRole('alert')
          .getByText('会话读取暂不可用。', { exact: true })
          .waitFor();
        expect(
          await dialog.getByText('暂无已归档会话', { exact: true }).count(),
        ).toBe(0);
        expect(await title.count()).toBe(retained ? 1 : 0);
        const before = f.state.archivedSessionReads;
        f.state.failArchivedSessions = false;
        await dialog
          .getByRole('button', { name: '重新加载会话列表', exact: true })
          .click();
        await showFlowRow();
        await expect.poll(() => dialog.getByRole('alert').count()).toBe(0);
        expect(f.state.archivedSessionReads).toBeGreaterThan(before);
        expect(f.state.writes).toEqual([]);
        expect(f.state.blockedWrites).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('keeps a general employee with empty overrides identifiable by its real name and template color through archive and restore', async () => {
    const f = await fixture({ generalEmpty: true });
    try {
      const confirm = await f.begin();
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      const heading = dialog.getByRole('heading', {
        name: '项目助理',
        exact: true,
      });
      await heading.waitFor();
      const row = dialog.locator('article').filter({
        has: f.page.getByRole('heading', { name: '项目助理', exact: true }),
      });
      expect(await row.locator('span[aria-hidden="true"]').textContent()).toBe(
        '项',
      );
      expect(
        await row
          .locator('span[aria-hidden="true"]')
          .evaluate((node) =>
            (node as HTMLElement).style.getPropertyValue('--employee-start'),
          ),
      ).toBe(employeeColorPalette.rose.value);
      expect(await dialog.getByText('AI 员工', { exact: true }).count()).toBe(
        0,
      );
      expect(f.state.instances[1]!.profile).toEqual({});
      expect(f.state.writes[0]?.path).toBe(
        `/api/v1/employee-instances/${id(17)}/lifecycle`,
      );
      await row.getByRole('button', { name: '恢复员工', exact: true }).click();
      await expect
        .poll(() =>
          dialog
            .getByText('当前没有可恢复的已归档员工', { exact: true })
            .count(),
        )
        .toBe(1);
      expect(f.state.instances[1]!.profile).toEqual({});
      expect(f.state.writes[1]?.body.operation).toBe('restore');
      expect(f.state.writes[1]?.path).toBe(
        `/api/v1/employee-instances/${id(17)}/lifecycle`,
      );
      expect(f.state.blockedWrites).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('keeps mobile archive overlays outside the page scrollbar gutter and restores the page layout on close', async () => {
    const f = await fixture({ width: 390 });
    const pagePolicy = () =>
      f.page.evaluate(() => {
        const root = document.documentElement;
        const style = getComputedStyle(root);
        return {
          gutter: style.scrollbarGutter,
          overflow: style.overflowY,
          bodyOverflow: getComputedStyle(document.body).overflowY,
          scrollable: root.scrollHeight > root.clientHeight,
        };
      });
    try {
      const before = await pagePolicy();
      expect(before).toMatchObject({ gutter: 'stable', overflow: 'scroll' });
      const expectLocked = () =>
        expect
          .poll(async () => {
            const policy = await pagePolicy();
            return {
              gutter: policy.gutter,
              locked:
                policy.overflow === 'hidden' ||
                (policy.overflow === 'scroll' &&
                  policy.bodyOverflow === 'hidden' &&
                  !policy.scrollable),
            };
          })
          .toEqual({ gutter: before.gutter, locked: true });
      const confirm = await f.begin();
      await expectMobileConfirmation(confirm);
      await expectLocked();
      await confirm.getByRole('button', { name: '取消', exact: true }).click();
      const detail = f.page.getByRole('dialog', {
        name: '流程哥员工详情',
        exact: true,
      });
      await detail.waitFor();
      await expectLocked();
      await detail.getByRole('button', { name: '关闭', exact: true }).click();
      await expect.poll(pagePolicy).toEqual(before);

      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .last()
        .click();
      const archived = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await archived
        .getByText('当前没有可恢复的已归档员工', { exact: true })
        .waitFor();
      await expectMobileRoot(archived);
      await expectLocked();
      await f.page.setViewportSize({ width: 1440, height: 950 });
      expect((await archived.boundingBox())!.width).toBe(560);
      await expectLocked();
      await f.page.setViewportSize({ width: 390, height: 950 });
      await expectMobileRoot(archived);
      await expectLocked();
      await archived
        .getByRole('button', { name: '关闭归档', exact: true })
        .click();
      await expect.poll(pagePolicy).toEqual(before);
      expect(f.state.writes).toEqual([]);
      expect(f.state.blockedWrites).toEqual([]);
      expect(f.state.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('uses the shared workbench presets at the former full-screen breakpoint', async () => {
    const f = await fixture({ width: 680 });
    try {
      const confirm = await f.begin();
      await expectMobileConfirmation(confirm);
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog
        .getByRole('heading', { name: '流程哥', exact: true })
        .waitFor();
      await expectMobileRoot(dialog);
    } finally {
      await f.close();
    }
  });

  it.each([1440, 390])(
    'keeps the archive surface in the saved real dark theme at width %s',
    async (width) => {
      const f = await fixture({ width, dark: true, archived: true });
      try {
        await expect
          .poll(() => f.page.locator('body').getAttribute('data-ds-dark-theme'))
          .not.toBeNull();
        await f.page
          .getByRole('button', { name: '查看归档', exact: true })
          .last()
          .click();
        const dialog = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        await dialog.getByText('流程哥', { exact: true }).waitFor();
        const paint = await dialog.evaluate((node) => ({
          background: getComputedStyle(node).backgroundColor,
          color: getComputedStyle(node).color,
          width: node.getBoundingClientRect().width,
          viewport: innerWidth,
          headingFont: getComputedStyle(node.querySelector('h2')!).fontSize,
          headingLine: getComputedStyle(node.querySelector('h2')!).lineHeight,
        }));
        expect(paint.background).not.toBe('rgba(0, 0, 0, 0)');
        expect(paint.background).not.toBe('rgb(255, 255, 255)');
        expect(paint.color).not.toBe(paint.background);
        expect(paint.width).toBeLessThanOrEqual(paint.viewport);
        expect(paint.headingFont).toBe('20px');
        expect(paint.headingLine).toBe('28px');
        if (width === 390) await expectMobileRoot(dialog);
        await dialog.screenshot({
          path: resolve(evidence, `archive-employees-dark-${width}.png`),
        });
      } finally {
        await f.close();
      }
    },
  );
});
