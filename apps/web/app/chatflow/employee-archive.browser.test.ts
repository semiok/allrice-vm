/** Actual tenant, detail, native Modal and lifecycle UI; scoped synthetic HTTP. */
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  defaultUserPreferences,
  EmployeeDetailsSchema,
  EmployeeInstanceLifecycleInputSchema,
  EmployeeInstanceSchema,
  EmployeeSkillCatalogSchema,
  PersonalSceneSkillCatalogSchema,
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
type SessionListRead = {
  employeeId: string | null;
  cursor: string | null;
  filter: string | null;
  login?: string;
  account?: string;
};
type HeldReply = () => Promise<ReturnType<typeof json> | undefined>;
function extraSessions(n: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...session(n),
    id: id(n * 100 + index),
    title: `员工 ${n} 的归档会话 ${index + 1}`,
    archivedAt: now,
  }));
}

// Keep the real archive entry mounted while the login or account changes.
// The stale directory row remains present on purpose.
const loginScopeFixture = `
  import { useEffect, useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { OpenEmployeeArchive, OpenEmployeeArchiveSettings, useEmployeeSidebarManagement } from '../app/chatflow/4.0/employee-sidebar-management';
  import { EmployeeArchiveDialog } from '../app/chatflow/employee-archive';
  import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
  import { installPageWriteFence, sealIdlePageWrites } from '../lib/d-entry/page-write-safety';
  import '../app/dsh-upstream/design-platform.css';
  import '../app/dsh-upstream/base.css';
  import '@allrice/ui/tokens.css';
  import '@allrice/ui/styles.css';

  const headers = { 'x-allrice-expected-viewer-id': '${id(5)}' };
  const stale = ${JSON.stringify({ ...session(17), archivedAt: now })};
  const workspace = {
    organizationId: '${id(3)}', workspaceId: '${id(4)}', viewerId: '${id(5)}',
    employees: [], sessions: [stale], employeeProfiles: [], sessionModels: [],
    canAdminister: false,
  };
  const noop = () => {};
  const params = new URLSearchParams(location.search);
  const guard = params.has('account-guard');
  const carrier = params.has('carrier');
  const lifetime = new AbortController();
  let account = '${id(92)}';
  const root = document.getElementById('root');
  const app = document.createElement('main');
  if (guard) {
    app.id = 'app';
    root.replaceWith(app);
    app.append(root);
    installPageWriteFence(app, (id) => id === 'test-account');
    window.addEventListener('test-seal-account', () => {
      app.dataset.writeIdle = String(sealIdlePageWrites(app, 'test-account'));
    });
  }
  function acceptAccountReply(reply) {
    if (reply.status === 401) {
      app.hidden = true;
      app.inert = true;
      lifetime.abort();
      app.dataset.signedOut = 'true';
    }
    lifetime.signal.throwIfAborted();
    return reply;
  }
  const management = {
    scopeId: 'test-employee-sidebar',
    get headers() {
      return carrier ? {...headers, 'x-allrice-account-id': account} : headers;
    },
    onEmployeeChanged: noop,
    onSessionChanged: noop,
    lifetime: guard ? lifetime.signal : undefined,
    acceptSessionChangeReply: guard ? acceptAccountReply : undefined,
  };
  const queries = params.has('confirmation-scope')
    ? createWorkbenchQueryDocument({
        documentGeneration: 'employee-archive-spec',
        organizationId: workspace.organizationId,
        personId: workspace.viewerId,
      }, lifetime.signal)
    : undefined;
  const employeeScope = (employeeInstanceId) => queries.openEmployeeScope({
    workspaceId: workspace.workspaceId, employeeInstanceId, moduleId: 'employee',
  }, lifetime.signal);
  function ConfirmationFixture({workspace}) {
    const sidebar = useEmployeeSidebarManagement(workspace, management, undefined, employeeScope);
    return <div id="chat-sidebar">
      <button onClick={() => sidebar.openDetails('${id(17)}')}>查看流程哥详情</button>
      {sidebar.overlays}
    </div>;
  }
  function Fixture() {
    const [loginSessionId, setLoginSessionId] = useState('${id(90)}');
    const [sessions, setSessions] = useState(workspace.sessions);
    const [, publishCarrier] = useState(0);
    const [open, setOpen] = useState(true);
    useEffect(() => {
      const signIn = () => setLoginSessionId('${id(91)}');
      const renew = () => {
        account = '${id(93)}';
        publishCarrier((value) => value + 1);
      };
      const publishDirectory = (event) => setSessions(event.detail);
      window.addEventListener('test-archive-directory', publishDirectory);
      window.addEventListener('test-new-login', signIn);
      window.addEventListener('test-renew-account', renew);
      return () => {
        window.removeEventListener('test-archive-directory', publishDirectory);
        window.removeEventListener('test-new-login', signIn);
        window.removeEventListener('test-renew-account', renew);
      };
    }, []);
    const currentWorkspace = {...workspace, loginSessionId, sessions};
    if (params.has('confirmation-scope'))
      return <ConfirmationFixture workspace={currentWorkspace} />;
    if (params.has('embedded'))
      return <section role="dialog" aria-label="设置" style={{ margin: '0 auto', maxWidth: 640, padding: 16 }}>
        <OpenEmployeeArchiveSettings workspace={{...currentWorkspace, writable:true}}
          management={management} lifetime={lifetime.signal} />
      </section>;
    if (!open) return <button onClick={() => setOpen(true)}>查看归档</button>;
    if (carrier)
      return <OpenEmployeeArchive workspace={currentWorkspace}
        management={management} onClose={() => setOpen(false)} />;
    return <EmployeeArchiveDialog workspace={currentWorkspace}
      headers={headers} entry="4.0" activeId={stale.id}
      onEmployeeChanged={noop} onSessionUpdated={noop} onSessionActivities={noop}
      onSelectSession={noop} onPrepareSession={noop} onClose={() => setOpen(false)}
      lifetime={management.lifetime}
      acceptSessionChangeReply={management.acceptSessionChangeReply} />;
  }
  createRoot(root).render(<Fixture />);
`;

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
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const options = {
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
    } as const;
    const result = await build({
      ...options,
      entryPoints: ['apps/web/test/employee-archive-page.tsx'],
      outdir: '/employee-archive-fixture',
    });
    const login = await build({
      ...options,
      stdin: {
        contents: loginScopeFixture,
        loader: 'tsx',
        resolveDir: resolve('apps/web/test'),
      },
      outfile: '/employee-archive-fixture/archive-login-scope.js',
    });
    const assets = new Map<string, Uint8Array>(
      [...result.outputFiles, ...login.outputFiles].map(
        (file: { path: string; contents: Uint8Array }) => [
          file.path.slice(file.path.lastIndexOf('/')),
          file.contents,
        ],
      ),
    );
    server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://localhost').pathname;
      const asset = assets.get(path);
      const entry =
        path === '/login-scope'
          ? 'archive-login-scope'
          : 'employee-archive-page';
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
          `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/${entry}.css"><div id="root"></div><script type="module" src="/${entry}.js"></script>`,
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
      zero?: boolean;
      dark?: boolean;
      archived?: boolean;
      shared?: boolean;
      cannotArchive?: boolean;
      paginate?: boolean;
      holdWrite?: boolean;
      sessionArchived?: boolean;
      failArchivedSessions?: boolean;
      sessionPageSize?: number;
      loginScope?: boolean;
      accountGuard?: boolean;
      carrier?: boolean;
      confirmationScope?: boolean;
      embedded?: boolean;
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
    const writeGate = gate();
    const state = {
      instances: [instance(7), instance(17, options.archived)],
      withdrawnInstanceIds: new Set<string>(),
      writes: [] as Array<{
        path: string;
        body: ReturnType<typeof EmployeeInstanceLifecycleInputSchema.parse>;
      }>,
      employeeWriteAccounts: [] as Array<string | undefined>,
      contentAccounts: [] as Array<string | undefined>,
      contentGate: undefined as Promise<void> | undefined,
      blockedWrites: [] as string[],
      errors: [] as string[],
      historyReads: [] as string[],
      heldHistory: undefined as Promise<void> | undefined,
      historyReply: undefined as
        ((account?: string) => ReturnType<HeldReply>) | undefined,
      historyAccounts: [] as Array<string | undefined>,
      failWrite: false,
      restoreQuotaFull: false,
      dropReceipt: false,
      failReadback: false,
      heldWrite: options.holdWrite ? writeGate.promise : null,
      lifecycleStatus: undefined as number | undefined,
      selectedReads: 0,
      employeeReply: undefined as HeldReply | undefined,
      sessionTitles: new Map<string, string>(),
      sessionArchived: options.sessionArchived ?? false,
      failArchivedSessions: options.failArchivedSessions ?? false,
      archivedSessionReads: 0,
      sessionReads: [] as SessionListRead[],
      extraSessions: [] as Array<ReturnType<typeof extraSessions>[number]>,
      sessionReply: undefined as
        | ((
            read: SessionListRead,
          ) => Promise<ReturnType<typeof json> | undefined>)
        | undefined,
      sessionWrites: [] as unknown[],
      sessionWriteLogins: [] as Array<string | undefined>,
      sessionWriteReply: undefined as HeldReply | undefined,
      sessionReadbackStatus: undefined as number | undefined,
      sessionReadbacks: 0,
      unsupported: [] as string[],
    };
    const flowName = '流程哥';
    const currentDetails = (n: number, canArchive = n !== 7) => {
      const data = details(n, canArchive);
      if (n === 17) {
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
        path.includes('scene-skills') ||
        path.includes('scene-files') ||
        path.includes('scene-reads')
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
          state.employeeWriteAccounts.push(
            request.headers()['x-allrice-account-id'],
          );
          if (state.heldWrite) await state.heldWrite;
          if (state.lifecycleStatus)
            return route.fulfill(json({}, state.lifecycleStatus));
          if (
            body.operation === 'restore' &&
            state.withdrawnInstanceIds.has(current.id)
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
        if (request.method() === 'PATCH' && !single[2]) {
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
        if (single[2] === 'content') {
          state.contentAccounts.push(request.headers()['x-allrice-account-id']);
          await state.contentGate;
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
        }
        state.selectedReads++;
        const reply = await state.employeeReply?.();
        if (reply) return route.fulfill(reply);
        if (state.failReadback)
          return route.fulfill(
            json({ error: { message: '读取暂不可用。' } }, 503),
          );
        return route.fulfill(json({ instance: current }));
      }
      if (path === '/api/v1/employee-instances' && request.method() === 'GET') {
        state.historyReads.push(url.searchParams.get('beforeId') ?? 'first');
        const account = request.headers()['x-allrice-account-id'];
        state.historyAccounts.push(account);
        await state.heldHistory;
        const reply = await state.historyReply?.(account);
        if (reply) return route.fulfill(reply);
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
      if (path === '/api/v1/sessions' && request.method() === 'GET') {
        const target = url.searchParams.get('employeeInstanceId');
        const archived = url.searchParams.get('archived');
        const cursor = url.searchParams.get('cursor');
        const login = request.headers()['x-allrice-expected-session-id'];
        const account = request.headers()['x-allrice-account-id'];
        const read = {
          employeeId: target,
          filter: archived,
          cursor,
          ...(login && { login }),
          ...(account && { account }),
        };
        state.sessionReads.push(read);
        const includeEmployeeHistory =
          url.searchParams.get('includeArchivedEmployeeHistory') === 'true';
        expect(url.searchParams.get('entry')).toBe('4.0');
        expect(request.headers()['x-allrice-expected-viewer-id']).toBe(id(5));
        if (archived === 'only') {
          state.archivedSessionReads++;
          if (state.failArchivedSessions)
            return route.fulfill(
              json({ error: { message: '会话读取暂不可用。' } }, 503),
            );
        }
        const sessions = [
          currentSession(17),
          ...state.extraSessions,
          currentSession(7),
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
        const from = Number(cursor ?? 0);
        const to = options.sessionPageSize
          ? from + options.sessionPageSize
          : sessions.length;
        const response = await state.sessionReply?.(read);
        // A read may be aborted while the test deliberately holds its reply.
        return route
          .fulfill(
            response ??
              json({
                sessions: sessions.slice(from, to),
                nextCursor: to < sessions.length ? String(to) : null,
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
                                employeeAssignmentId:
                                  first.employeeAssignmentId,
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
          )
          .catch((error: unknown) => {
            if (!response && !state.sessionReply) throw error;
          });
      }
      const history = /^\/api\/v1\/sessions\/([a-f0-9-]{36})$/.exec(path);
      if (
        history &&
        request.method() === 'GET' &&
        state.sessionReadbackStatus
      ) {
        state.sessionReadbacks++;
        return route.fulfill(json({}, state.sessionReadbackStatus));
      }
      if (history && request.method() === 'PATCH') {
        const body: unknown = request.postDataJSON();
        expect(url.searchParams.get('entry')).toBe('4.0');
        expect(url.searchParams.get('employeeInstanceId')).toBe(id(17));
        state.sessionWrites.push(body);
        state.sessionWriteLogins.push(
          request.headers()['x-allrice-expected-session-id'],
        );
        const reply = await state.sessionWriteReply?.();
        if (reply) return route.fulfill(reply);
        if (body && typeof body === 'object' && 'archived' in body) {
          state.sessionArchived = body.archived === true;
          return route.fulfill(json({ session: currentSession(17) }));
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
      `${origin}/${options.loginScope || options.embedded ? 'login-scope' : ''}?${options.shared ? '&shared=1' : ''}${options.dark ? '&theme=dark' : ''}${options.zero ? '&zero=1' : ''}${options.accountGuard ? '&account-guard=1' : ''}${options.carrier ? '&carrier=1' : ''}${options.confirmationScope ? '&confirmation-scope=1' : ''}${options.embedded ? '&embedded=1' : ''}`,
    );
    const openDetails = async (name = flowName) => {
      const sidebar = page.locator('#chat-sidebar');
      if (options.confirmationScope) {
        await sidebar
          .getByRole('button', { name: `查看${name}详情`, exact: true })
          .click();
      } else {
        await sidebar.getByRole('treeitem', { name, exact: true }).hover();
        await sidebar
          .getByRole('button', { name: `${name}的员工操作`, exact: true })
          .click();
        await page
          .getByRole('menuitem', { name: '员工详情', exact: true })
          .click();
      }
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
    const openArchive = async () => {
      await page
        .locator('#chat-sidebar')
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      return page.getByRole('dialog', { name: '已归档', exact: true });
    };
    const showSessionRow = async (dialog: Locator) => {
      const group = dialog.locator(`[data-row-key="workspace:${id(17)}"]`);
      await group.waitFor();
      if ((await group.getAttribute('aria-expanded')) !== 'true')
        await group.click();
      const row = dialog.locator(`[data-row-key="session:${id(1)}"]`);
      await row.waitFor();
      return row;
    };
    const restoreSession = async (dialog: Locator) => {
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      const row = await showSessionRow(dialog);
      await row.hover();
      await row.locator('button[aria-label]').last().click();
      await page.getByText('恢复对话', { exact: true }).click();
    };
    return {
      page,
      state,
      openDetails,
      begin,
      openArchive,
      showSessionRow,
      restoreSession,
      releaseWrite: writeGate.release,
      close: async () => {
        writeGate.release();
        await page.close();
      },
    };
  }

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
      });
      try {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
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
        for (const name of ['重命名', '归档会话']) {
          const action = page.getByRole('menuitem', { name, exact: true });
          const geometry = await action.evaluate((button) => {
            const [icon, label] = button.children;
            const text = document.createRange();
            text.selectNodeContents(label!);
            return {
              gap:
                text.getBoundingClientRect().left -
                icon!.getBoundingClientRect().right,
              alignment: getComputedStyle(button).justifyContent,
            };
          });
          expect(geometry.alignment).toBe('flex-start');
          expect(geometry.gap).toBeGreaterThanOrEqual(7.5);
          expect(geometry.gap).toBeLessThanOrEqual(10.5);
        }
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
        if (width < 760) await expectMobileRoot(archiveDialog);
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
        await sidebar
          .getByRole('treeitem', { name: '流程哥', exact: true })
          .hover();
        await sidebar.getByRole('button', { name: '流程哥的员工操作' }).click();
        await page
          .getByRole('menuitem', { name: '员工详情', exact: true })
          .click();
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
        expect(state.instances[0]).toMatchObject({
          id: id(7),
          revision: 2,
          profile: { name: 'Rice' },
        });
        expect(
          await sidebar.locator(`[data-row-key="workspace:${id(7)}"]`).count(),
        ).toBe(1);
        expect(
          await sidebar
            .locator(
              'section[aria-label="Rice"] button[aria-label="Rice的员工操作"]',
            )
            .count(),
        ).toBe(1);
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
  it('only offers employee creation on the 4.0 no-active-employee page', async () => {
    const { page, close } = await fixture({ zero: true, archived: true });
    try {
      await page
        .getByRole('heading', { name: '还没有 AI 员工', exact: true })
        .waitFor();
      await page
        .getByRole('button', { name: '创建 AI 员工', exact: true })
        .waitFor();
      expect(await page.getByRole('button').count()).toBe(1);
      expect(await page.getByRole('link').count()).toBe(0);
    } finally {
      await close();
    }
  });

  it('keeps the inherited identity in both archive tabs after the employee leaves the directory', async () => {
    const f = await fixture({
      loginScope: true,
      archived: true,
      sessionArchived: true,
    });
    try {
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog
        .getByRole('button', { name: '关闭归档', exact: true })
        .click();
      await dialog.waitFor({ state: 'hidden' });
      const employee = {
        ...f.state.instances[1]!,
        kind: 'general',
        profile: {},
      };
      const name = '归档模板员工';
      f.state.historyReply = async () =>
        json({
          instances: [employee],
          restorableInstances: [employee],
          identities: [{ id: employee.id, name, accentColor: 'plum' }],
          nextBeforeId: null,
        });
      f.state.sessionReply = async () =>
        json({
          sessions: [
            {
              ...session(17),
              employeeName: name,
              employeeAccentColor: 'plum',
              archivedAt: now,
            },
          ],
          nextCursor: null,
        });
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      await dialog.getByRole('heading', { name, exact: true }).waitFor();
      const avatar = dialog.locator('svg[data-employee-avatar]');
      expect(await avatar.getAttribute('data-employee-avatar')).toBe('plum');
      await dialog
        .getByRole('button', { name: '查看对话', exact: true })
        .click();
      const group = dialog.getByRole('treeitem', {
        name: name + '（已撤回）',
        exact: true,
      });
      await group.waitFor();
      expect(
        await group
          .locator('svg[data-employee-avatar]')
          .getAttribute('data-employee-avatar'),
      ).toBe('plum');
    } finally {
      await f.close();
    }
  });

  it.each([
    [1440, false],
    [1440, true],
    [390, false],
    [390, true],
  ] as const)(
    'restores inline archive rows and keeps the employee actions on one line (%i, dark=%s)',
    async (width, dark) => {
      const { page, state, close } = await fixture({
        width,
        dark,
        embedded: true,
        archived: true,
        sessionArchived: true,
      });
      try {
        const dialog = page.getByRole('dialog', { name: '设置', exact: true });
        const conversations = dialog.getByRole('tab', {
          name: '已归档会话',
          exact: true,
        });
        const employees = dialog.getByRole('tab', {
          name: '已归档员工',
          exact: true,
        });
        const row = dialog
          .getByRole('list', { name: '归档会话列表' })
          .getByRole('listitem')
          .first();
        await row.waitFor();
        expect(await row.getByRole('button').count()).toBe(1);
        await employees.click();
        const employee = dialog
          .getByRole('listitem')
          .filter({ hasText: '流程哥' });
        const view = employee.getByRole('button', {
          name: '查看对话',
          exact: true,
        });
        const restore = employee.getByRole('button', {
          name: '恢复 流程哥',
          exact: true,
        });
        await view.waitFor();
        const geometry = await employee.evaluate((node) => {
          const box = (element: Element) => element.getBoundingClientRect();
          const [view, restore] = node.querySelectorAll('button');
          return {
            identity: box(node.firstElementChild!).toJSON(),
            view: box(view!).toJSON(),
            restore: box(restore!).toJSON(),
            row: box(node).toJSON(),
          };
        });
        expect(geometry.view.x).toBeGreaterThanOrEqual(geometry.identity.right);
        expect(geometry.restore.right).toBeLessThanOrEqual(geometry.row.right);
        expect(geometry.view.y + geometry.view.height / 2).toBeCloseTo(
          geometry.identity.y + geometry.identity.height / 2,
          0,
        );
        await mkdir(evidence, { recursive: true });
        await page.screenshot({
          path: resolve(
            evidence,
            `settings-archive-employees-${width}-${dark ? 'dark' : 'light'}.png`,
          ),
        });
        await view.click();
        await dialog.getByText('流程哥的对话', { exact: true }).waitFor();
        await row.waitFor();
        expect(await page.getByRole('dialog').count()).toBe(1);
        expect(
          state.sessionReads.some(({ employeeId }) => employeeId === id(17)),
        ).toBe(true);
        await dialog
          .getByRole('button', { name: '返回员工列表', exact: true })
          .click();
        await restore.click();
        await dialog.getByText('暂无已归档员工', { exact: true }).waitFor();
        expect(
          state.writes.some(({ body }) => body.operation === 'restore'),
        ).toBe(true);
        await conversations.click();
        await row.getByRole('button', { name: /^恢复 / }).click();
        await dialog.getByText('暂无已归档会话', { exact: true }).waitFor();
        expect(state.sessionWrites).toEqual([{ archived: false }]);
        expect(state.errors).toEqual([]);
      } finally {
        await close();
      }
    },
  );

  it('restores an eligible employee from the paginated 4.0 workbench archive', async () => {
    const { page, state, close } = await fixture({
      archived: true,
      paginate: true,
    });
    try {
      state.instances[0]!.archivedAt = now;
      state.withdrawnInstanceIds.add(id(7));
      await page
        .locator('#chat-sidebar')
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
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
      await dialog
        .getByText('当前没有可恢复的已归档员工', { exact: true })
        .waitFor();
      expect(await restore.count()).toBe(0);
      expect(state.instances[1]).toMatchObject({
        archivedAt: null,
        revision: 3,
      });
      expect(state.writes).toEqual([
        {
          path: `/api/v1/employee-instances/${id(17)}/lifecycle`,
          body: expect.objectContaining({
            operation: 'restore',
            expectedRevision: 2,
            sourceRevision: 2,
          }),
        },
      ]);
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

  it('keeps the confirmation and target while the archive request is pending', async () => {
    const f = await fixture({ holdWrite: true, width: 390, paginate: true });
    try {
      const confirm = await f.begin();
      await expectMobileConfirmation(confirm);
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      expect(f.state.historyReads).toEqual([]);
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
      await confirm.waitFor({ state: 'hidden' });
      expect(f.state.selectedReads).toBeGreaterThan(0);
      expect(f.state.historyReads).toEqual([]);
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .getByRole('heading', { name: '流程哥', exact: true })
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

  it('reconciles a lost receipt by current read instead of reporting a false failure', async () => {
    const f = await fixture();
    try {
      f.state.dropReceipt = true;
      const confirm = await f.begin();
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await confirm.waitFor({ state: 'hidden' });
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .getByRole('heading', { name: '流程哥', exact: true })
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
      await confirm.waitFor({ state: 'hidden' });
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .getByRole('heading', { name: '流程哥', exact: true })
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

  it.each([false, true])(
    'retries archived conversation reads without showing a false empty state or losing retained rows (retained=%s)',
    async (retained) => {
      const f = await fixture({
        sessionArchived: true,
        failArchivedSessions: !retained,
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
        const row = dialog.getByText('保留的员工旧对话', { exact: true });
        if (retained) {
          await row.waitFor();
          f.state.failArchivedSessions = true;
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        }
        const alert = dialog.getByRole('alert');
        await alert.filter({ hasText: /^会话读取暂不可用。$/ }).waitFor();
        expect(await row.count()).toBe(retained ? 1 : 0);
        expect(
          await dialog.getByText('暂无已归档会话', { exact: true }).count(),
        ).toBe(0);
        const before = f.state.archivedSessionReads;
        f.state.failArchivedSessions = false;
        await dialog
          .getByRole('button', { name: '重新加载会话列表', exact: true })
          .click();
        await row.waitFor();
        await expect.poll(() => alert.count(), { timeout: 10_000 }).toBe(0);
        expect(f.state.archivedSessionReads).toBeGreaterThan(before);
        expect(f.state.writes).toEqual([]);
        expect(f.state.sessionWrites).toEqual([]);
        expect(f.state.blockedWrites).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('loads only the active tab and joins focus refreshes without replaying expanded employee pages', async () => {
    const f = await fixture({ archived: true, sessionPageSize: 5 });
    const refresh = gate();
    try {
      f.state.extraSessions = [
        ...extraSessions(17, 11),
        ...extraSessions(7, 11),
      ];
      const dialog = await f.openArchive();
      const employeeTab = dialog.getByRole('tab', {
        name: '员工',
        exact: true,
      });
      const conversationTab = dialog.getByRole('tab', {
        name: '对话',
        exact: true,
      });
      await dialog
        .getByRole('heading', { name: '流程哥', exact: true })
        .waitFor();
      expect(await employeeTab.getAttribute('aria-selected')).toBe('true');
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      expect(f.state.sessionReads).toEqual([]);

      await conversationTab.click();
      for (const [employee, name] of [
        [17, '流程哥'],
        [7, 'Rice'],
      ] as const) {
        const group = dialog.getByRole('region', { name, exact: true });
        const toggle = group.locator(
          `[data-row-key="workspace:${id(employee)}"]`,
        );
        await toggle.waitFor();
        if ((await toggle.getAttribute('aria-expanded')) !== 'true')
          await toggle.click();
        const next = group.getByRole('button', {
          name: /展开其余|展开更多会话/,
        });
        if (
          (await group
            .getByText(`员工 ${employee} 的归档会话 7`, { exact: true })
            .count()) === 0
        ) {
          await next.click();
          // Each click must fetch a further page or reveal the already-read rows.
          await group
            .getByText(`员工 ${employee} 的归档会话 7`, { exact: true })
            .waitFor();
        }
      }
      expect(
        f.state.sessionReads.filter(({ employeeId }) => employeeId),
      ).toHaveLength(3);
      const listReads = f.state.sessionReads.length;
      const historyReads = f.state.historyReads.length;
      f.state.sessionReply = async () => {
        await refresh.promise;
        return undefined;
      };
      await f.page.evaluate(() => {
        for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('focus'));
      });
      await expect.poll(() => f.state.sessionReads.length).toBe(listReads + 1);
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      expect(f.state.historyReads).toHaveLength(historyReads);
      const read = f.page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/v1/sessions',
      );
      refresh.release();
      await read;
      const previews = [
        { employeeId: null, cursor: null, filter: 'only' },
        { employeeId: id(7), cursor: null, filter: 'only' },
      ];
      await expect
        .poll(() => f.state.sessionReads.slice(listReads))
        .toEqual(previews);
      await dialog.getByText('员工 7 的归档会话 1', { exact: true }).waitFor();
      expect(
        await dialog.getByText('员工 7 的归档会话 7', { exact: true }).count(),
      ).toBe(0);
    } finally {
      refresh.release();
      await f.close();
    }
  });

  it('keeps a collapsed group loadable and drops an unverified tail even when its count stays the same', async () => {
    const f = await fixture({ archived: true, sessionPageSize: 5 });
    try {
      f.state.extraSessions = [
        ...extraSessions(17, 11),
        ...extraSessions(7, 11),
      ];
      await f.page.evaluate(
        ({ key, rice }) =>
          localStorage.setItem(key, JSON.stringify({ [rice]: false })),
        {
          key: `allrice.employee-tree.v1:${id(3)}:${id(4)}:${id(5)}`,
          rice: id(7),
        },
      );
      const dialog = await f.openArchive();
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      const flow = dialog.getByRole('region', { name: '流程哥', exact: true });
      const rice = dialog.getByRole('region', { name: 'Rice', exact: true });
      const flowToggle = flow.locator(`[data-row-key="workspace:${id(17)}"]`);
      const riceToggle = rice.locator(`[data-row-key="workspace:${id(7)}"]`);
      await flowToggle.waitFor();
      if ((await flowToggle.getAttribute('aria-expanded')) !== 'true')
        await flowToggle.click();
      expect(await riceToggle.getAttribute('aria-expanded')).toBe('false');
      const more = flow.getByRole('button', { name: /展开其余|展开更多会话/ });
      const refresh = async () => {
        const response = f.page.waitForResponse((reply) => {
          const url = new URL(reply.url());
          return (
            url.pathname === '/api/v1/sessions' &&
            !url.searchParams.has('employeeInstanceId')
          );
        });
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await (await response).finished();
        await f.page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
      };
      await refresh();
      const old = flow.getByText('员工 17 的归档会话 7', { exact: true });
      await more.click();
      await old.waitFor();
      expect(f.state.sessionReads.at(-1)).toMatchObject({
        employeeId: id(17),
        cursor: '5',
      });

      const removed = f.state.extraSessions.findIndex(
        (row) => row.title === '员工 17 的归档会话 7',
      );
      f.state.extraSessions[removed] = {
        ...f.state.extraSessions[removed]!,
        id: id(8000),
        title: '替换的归档会话',
      };
      await refresh();
      await old.waitFor({ state: 'hidden' });
      expect(
        await flow.getByText('保留的员工旧对话', { exact: true }).isVisible(),
      ).toBe(true);
      await more.click();
      await flow.getByText('替换的归档会话', { exact: true }).waitFor();
      expect(await old.count()).toBe(0);

      expect(
        f.state.sessionReads.some((read) => read.employeeId === id(7)),
      ).toBe(false);
      await riceToggle.click();
      await rice.getByText('员工 7 的归档会话 1', { exact: true }).waitFor();
      expect(f.state.sessionReads.at(-1)).toMatchObject({
        employeeId: id(7),
        cursor: null,
      });
    } finally {
      await f.close();
    }
  });

  it.each([403, 404])(
    'clears the archive on %i and fences the other in-flight list read',
    async (status) => {
      const f = await fixture({ archived: true, sessionPageSize: 5 });
      const late = gate();
      const reject = gate();
      try {
        f.state.extraSessions = extraSessions(17, 11);
        const dialog = await f.openArchive();
        await dialog.getByRole('tab', { name: '对话', exact: true }).click();
        const tree = dialog.getByRole('tree', { name: '员工与工作' });
        const group = tree.getByRole('region', { name: '流程哥', exact: true });
        const toggle = group.locator(`[data-row-key="workspace:${id(17)}"]`);
        await toggle.waitFor();
        if ((await toggle.getAttribute('aria-expanded')) !== 'true')
          await toggle.click();
        const old = group.getByText('保留的员工旧对话', { exact: true });
        await old.waitFor();
        const reads = f.state.sessionReads.length;
        f.state.sessionReply = async ({ employeeId }) => {
          if (Boolean(employeeId) === (status === 404)) {
            await reject.promise;
            return json({}, status);
          }
          await late.promise;
          return undefined;
        };
        await group
          .getByRole('button', { name: /展开其余|展开更多会话/ })
          .click();
        await expect.poll(() => f.state.sessionReads.length).toBe(reads + 1);
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect.poll(() => f.state.sessionReads.length).toBe(reads + 2);
        const aborted = f.page.waitForEvent('requestfailed', {
          predicate: (request) => {
            const url = new URL(request.url());
            return (
              url.pathname === '/api/v1/sessions' &&
              url.searchParams.has('employeeInstanceId') === (status === 403)
            );
          },
          timeout: 4000,
        });
        reject.release();
        const alert = dialog.getByRole('alert');
        await alert
          .filter({
            hasText:
              status === 403
                ? '没有权限，如需使用请联系管理员'
                : '内容不存在或已删除',
          })
          .waitFor();
        expect(await old.count()).toBe(0);
        expect(await tree.count()).toBe(0);
        expect((await aborted).failure()?.errorText).toContain('ERR_ABORTED');
        late.release();
        await f.page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        expect(await tree.count()).toBe(0);
        expect(await alert.count()).toBe(1);
        expect(f.state.sessionReads).toHaveLength(reads + 2);
      } finally {
        reject.release();
        late.release();
        await f.close();
      }
    },
  );

  it('does not fall back to the workspace preview after the selected employee history is denied', async () => {
    const f = await fixture({ archived: true });
    try {
      const dialog = await f.openArchive();
      await dialog
        .getByRole('button', { name: '查看对话', exact: true })
        .click();
      const row = dialog.getByText('保留的员工旧对话', { exact: true });
      await row.waitFor();
      expect(f.state.sessionReads).toEqual([
        { employeeId: id(17), cursor: null, filter: 'true' },
      ]);
      f.state.sessionReply = async () => json({}, 403);
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await dialog
        .getByRole('alert')
        .filter({ hasText: '没有权限，如需使用请联系管理员' })
        .waitFor();
      expect(await row.count()).toBe(0);
      expect(await dialog.getByRole('tree').count()).toBe(0);
      expect(f.state.sessionReads).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  it.each([false, true])(
    'keeps scoped pagination contiguous when focus overlaps a third page (head changed: %s)',
    async (headChanged) => {
      const f = await fixture({ archived: true, sessionPageSize: 5 });
      const thirdPage = gate();
      try {
        f.state.extraSessions = extraSessions(17, 14);
        const dialog = await f.openArchive();
        await dialog
          .getByRole('button', { name: '查看对话', exact: true })
          .click();
        const second = dialog.getByText('员工 17 的归档会话 7', {
          exact: true,
        });
        const third = dialog.getByText('员工 17 的归档会话 12', {
          exact: true,
        });
        const more = dialog.getByRole('button', {
          name: /展开其余|展开更多会话/,
        });
        await more.click();
        await second.waitFor();
        f.state.sessionReply = async ({ cursor }) => {
          if (cursor === '10') await thirdPage.promise;
          return undefined;
        };
        await more.click();
        await expect.poll(() => f.state.sessionReads.at(-1)?.cursor).toBe('10');
        if (headChanged)
          f.state.extraSessions.unshift({
            ...extraSessions(17, 1)[0]!,
            id: id(8000),
            title: '新归档的对话',
          });
        const settled = (cursor: string | null) =>
          f.page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname === '/api/v1/sessions' &&
              url.searchParams.get('cursor') === cursor
            );
          });
        const refresh = settled(null);
        const thirdResult = headChanged
          ? f.page.waitForEvent('requestfailed', {
              predicate: (request) =>
                new URL(request.url()).searchParams.get('cursor') === '10',
              timeout: 4000,
            })
          : settled('10');
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await (await refresh).finished();
        if (headChanged) {
          await Promise.all([
            thirdResult,
            dialog.getByText('新归档的对话', { exact: true }).waitFor(),
          ]);
          expect(await third.count()).toBe(0);
          await more.click();
          await expect
            .poll(() => f.state.sessionReads.at(-1)?.cursor)
            .toBe('5');
        } else {
          thirdPage.release();
          await thirdResult;
          await third.waitFor();
        }
        await second.waitFor();
        expect(
          f.state.sessionReads.filter((read) => !read.cursor),
        ).toHaveLength(2);
      } finally {
        thirdPage.release();
        await f.close();
      }
    },
  );

  it.each([403, 404])(
    'aborts employee history when the restore read is denied with %i',
    async (status) => {
      const f = await fixture({ archived: true });
      const stale = gate();
      const target = gate();
      try {
        const dialog = await f.openArchive();
        const restore = dialog.getByRole('button', {
          name: '恢复员工',
          exact: true,
        });
        await restore.waitFor();
        f.state.employeeReply = async () => {
          await target.promise;
          return json({}, status);
        };
        await restore.click();
        await expect.poll(() => f.state.selectedReads).toBe(1);
        f.state.heldHistory = stale.promise;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect.poll(() => f.state.historyReads.length).toBe(2);
        const aborted = f.page.waitForEvent('requestfailed', {
          predicate: (request) =>
            new URL(request.url()).pathname === '/api/v1/employee-instances',
          timeout: 4000,
        });
        target.release();
        await dialog.getByRole('alert').waitFor();
        expect((await aborted).failure()?.errorText).toContain('ERR_ABORTED');
        stale.release();
        expect(await restore.count()).toBe(0);
        expect(
          await dialog
            .getByRole('heading', { name: '流程哥', exact: true })
            .count(),
        ).toBe(0);
        expect(f.state.writes).toEqual([]);
      } finally {
        target.release();
        stale.release();
        await f.close();
      }
    },
  );

  it.each([200, 403, 404])(
    'fences a pending restore response (%i) across closing and reopening the archive',
    async (status) => {
      const f = await fixture({ sessionArchived: true });
      const write = gate();
      const stale = gate();
      try {
        let dialog = await f.openArchive();
        f.state.sessionWriteReply = async () => {
          await write.promise;
          return status === 200 ? undefined : json({}, status);
        };
        await f.restoreSession(dialog);
        await expect.poll(() => f.state.sessionWrites.length).toBe(1);
        await dialog
          .getByRole('button', { name: '关闭归档', exact: true })
          .click();
        await dialog.waitFor({ state: 'hidden' });
        dialog = await f.openArchive();
        expect(
          await dialog
            .getByRole('tab', { name: '员工', exact: true })
            .getAttribute('aria-selected'),
        ).toBe('true');
        const patch = f.page.waitForResponse(
          (response) =>
            response.request().method() === 'PATCH' &&
            new URL(response.url()).pathname === `/api/v1/sessions/${id(1)}`,
        );
        if (status === 200) {
          write.release();
          await (await patch).finished();
          await f.page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => done()),
                ),
              ),
          );
          expect(f.state.sessionReads).toHaveLength(1);
        } else {
          f.state.sessionReply = async () => {
            await stale.promise;
            return undefined;
          };
          await dialog.getByRole('tab', { name: '对话', exact: true }).click();
          await expect.poll(() => f.state.sessionReads.length).toBe(2);
          const aborted = f.page.waitForEvent('requestfailed', {
            predicate: (request) =>
              new URL(request.url()).pathname === '/api/v1/sessions',
            timeout: 4000,
          });
          write.release();
          expect((await patch).status()).toBe(status);
          await dialog.getByRole('alert').waitFor();
          expect((await aborted).failure()?.errorText).toContain('ERR_ABORTED');
          stale.release();
          expect(await dialog.getByRole('tree').count()).toBe(0);
        }
      } finally {
        write.release();
        stale.release();
        await f.close();
      }
    },
  );

  it('lets the employee-specific tab read finish when the previous tab write succeeds', async () => {
    const f = await fixture({ archived: true, sessionArchived: true });
    const write = gate();
    const next = gate();
    try {
      const dialog = await f.openArchive();
      f.state.sessionWriteReply = async () => {
        await write.promise;
        return undefined;
      };
      await f.restoreSession(dialog);
      await expect.poll(() => f.state.sessionWrites.length).toBe(1);
      await dialog.getByRole('tab', { name: '员工', exact: true }).click();
      f.state.sessionReply = async () => {
        await next.promise;
        return undefined;
      };
      await dialog
        .getByRole('button', { name: '查看对话', exact: true })
        .click();
      await expect.poll(() => f.state.sessionReads.length).toBe(2);
      const patch = f.page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === `/api/v1/sessions/${id(1)}`,
      );
      write.release();
      await (await patch).finished();
      await f.page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      next.release();
      await dialog.getByText('保留的员工旧对话', { exact: true }).waitFor();
      expect(f.state.sessionReads).toEqual([
        { employeeId: null, cursor: null, filter: 'only' },
        { employeeId: id(17), cursor: null, filter: 'true' },
      ]);
    } finally {
      write.release();
      next.release();
      await f.close();
    }
  });

  it.each([200, 404])(
    'settles the second dispatched restore after a different dialog has reported denial (%i)',
    async (status) => {
      const f = await fixture({ sessionArchived: true });
      const first = gate();
      const second = gate();
      const stale = gate();
      try {
        await f.page.evaluate(() => {
          const app = document.createElement('div');
          app.id = 'app';
          const outcomes: unknown[] = [];
          Object.defineProperty(
            app,
            Symbol.for('allrice:d-entry:reconnect-fence'),
            {
              value: {
                begin: () => (outcome: unknown) => {
                  outcomes.push(outcome);
                  app.dataset.settled = JSON.stringify(outcomes);
                },
              },
            },
          );
          document.body.append(app);
        });
        f.state.sessionWriteReply = async () => {
          if (f.state.sessionWrites.length === 1) {
            await first.promise;
            return json({}, 403);
          }
          await second.promise;
          return status === 200 ? undefined : json({}, status);
        };
        const previous = await f.openArchive();
        await f.restoreSession(previous);
        await expect.poll(() => f.state.sessionWrites.length).toBe(1);
        await previous
          .getByRole('button', { name: '关闭归档', exact: true })
          .click();
        await previous.waitFor({ state: 'hidden' });
        const dialog = await f.openArchive();
        await f.restoreSession(dialog);
        await expect.poll(() => f.state.sessionWrites.length).toBe(2);
        const alert = dialog.getByRole('alert');
        first.release();
        await alert
          .filter({ hasText: '没有权限，如需使用请联系管理员' })
          .waitFor();
        await expect
          .poll(() => f.page.locator('#app').getAttribute('data-settled'))
          .toBe('[true]');
        expect(await dialog.getByRole('tree').count()).toBe(0);
        if (status === 404) {
          f.state.sessionReply = async () => {
            await stale.promise;
            return undefined;
          };
          await dialog
            .getByRole('button', { name: '重新加载会话列表' })
            .click();
          await expect.poll(() => f.state.sessionReads.length).toBe(3);
          const aborted = f.page.waitForEvent('requestfailed', {
            predicate: (request) =>
              new URL(request.url()).pathname === '/api/v1/sessions',
            timeout: 4000,
          });
          second.release();
          const [request] = await Promise.all([
            aborted,
            alert.filter({ hasText: '内容不存在或已删除' }).waitFor(),
          ]);
          expect(request.failure()?.errorText).toContain('ERR_ABORTED');
          stale.release();
        } else {
          second.release();
        }
        await expect
          .poll(() => f.page.locator('#app').getAttribute('data-settled'))
          .toBe('[true,true]');
        expect(await dialog.getByRole('tree').count()).toBe(0);
        expect(await alert.count()).toBe(1);
        expect(f.state.sessionReads).toHaveLength(status === 404 ? 3 : 2);
      } finally {
        first.release();
        second.release();
        stale.release();
        await f.close();
      }
    },
  );

  it('ignores running-session heartbeats while refreshing archive metadata and membership', async () => {
    const f = await fixture({ loginScope: true, sessionArchived: true });
    const publish = async (rows: object[]) =>
      f.page.evaluate(async (sessions) => {
        window.dispatchEvent(
          new CustomEvent('test-archive-directory', { detail: sessions }),
        );
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      }, rows);
    try {
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      await dialog.getByText('保留的员工旧对话', { exact: true }).waitFor();
      const active = { ...session(7), updatedAt: now, archivedAt: null };
      const archived = { ...session(17), archivedAt: now };
      const other = { ...active, id: id(167) };
      await publish([archived, active, other]);
      await expect.poll(() => f.state.sessionReads.length).toBe(2);
      await publish([
        archived,
        other,
        {
          ...active,
          updatedAt: '2026-11-06T00:00:00Z',
          running: true,
          activeRunIds: [id(166)],
          pendingInteraction: 'question',
        },
      ]);
      expect(f.state.sessionReads).toHaveLength(2);
      await publish([
        { ...archived, title: '已改名的归档', pinnedAt: now },
        active,
        other,
      ]);
      await expect.poll(() => f.state.sessionReads.length).toBe(3);
      await publish([archived, { ...active, archivedAt: now }, other]);
      await expect.poll(() => f.state.sessionReads.length).toBe(4);
    } finally {
      await f.close();
    }
  });

  it('supersedes a slow archive read when the authorized directory renames a conversation', async () => {
    const f = await fixture({ loginScope: true, sessionArchived: true });
    const oldRead = gate();
    try {
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      const original = dialog.getByText('保留的员工旧对话', { exact: true });
      await original.waitFor();
      f.state.sessionReply = async () => {
        if (f.state.sessionReads.length === 2) await oldRead.promise;
        return undefined;
      };
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect.poll(() => f.state.sessionReads.length).toBe(2);
      const aborted = f.page.waitForEvent('requestfailed', {
        predicate: (request) =>
          new URL(request.url()).pathname === '/api/v1/sessions',
      });
      void aborted.catch(() => {});
      const title = '授权目录更新后的归档';
      f.state.sessionTitles.set(id(1), title);
      await f.page.evaluate(
        (rows) => {
          window.dispatchEvent(
            new CustomEvent('test-archive-directory', { detail: rows }),
          );
        },
        [{ ...session(17), title, archivedAt: now }],
      );
      expect((await aborted).failure()?.errorText).toContain('ERR_ABORTED');
      await dialog.getByText(title, { exact: true }).waitFor();
      oldRead.release();
      await original.waitFor({ state: 'hidden' });
      expect(f.state.sessionReads).toHaveLength(3);
    } finally {
      oldRead.release();
      await f.close();
    }
  });

  it('does not reuse rows or pending reads when the viewer signs in again in the same workspace', async () => {
    const f = await fixture({ loginScope: true, sessionArchived: true });
    const oldRead = gate();
    const newRead = gate();
    try {
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      await dialog.getByRole('tab', { name: '对话', exact: true }).click();
      const title = dialog.getByText('保留的员工旧对话', { exact: true });
      await title.waitFor();
      expect(f.state.sessionReads.map((read) => read.login)).toEqual([id(90)]);

      f.state.sessionReply = async ({ login }) => {
        await (login === id(90) ? oldRead.promise : newRead.promise);
        return undefined;
      };
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect.poll(() => f.state.sessionReads.length).toBe(2);
      const aborted = f.page.waitForEvent('requestfailed', {
        predicate: (request) =>
          new URL(request.url()).pathname === '/api/v1/sessions' &&
          request.headers()['x-allrice-expected-session-id'] === id(90),
        timeout: 4000,
      });
      f.state.sessionTitles.set(id(1), '当前登录下读取的会话');
      await f.page.evaluate(() =>
        window.dispatchEvent(new Event('test-new-login')),
      );
      await dialog.getByRole('status', { name: '正在读取归档会话' }).waitFor();
      expect(await title.count()).toBe(0);
      expect((await aborted).failure()?.errorText).toContain('ERR_ABORTED');
      await expect
        .poll(() => f.state.sessionReads.map((read) => read.login))
        .toEqual([id(90), id(90), id(91)]);
      oldRead.release();
      newRead.release();
      await dialog.getByText('当前登录下读取的会话', { exact: true }).waitFor();
      expect(await title.count()).toBe(0);
    } finally {
      oldRead.release();
      newRead.release();
      await f.close();
    }
  });

  it.each([
    ['restore', false, 404],
    ['restore', true, 404],
    ['restore', true, 401],
    ['rename', false, 404],
  ] as const)(
    'settles a retired carrier %s denial and keeps renewed rows (reopen=%s, status=%i)',
    async (operation, reopen, status) => {
      const f = await fixture({
        loginScope: true,
        accountGuard: true,
        carrier: true,
        archived: operation === 'rename',
        sessionArchived: operation === 'restore',
      });
      const write = gate();
      try {
        const dialog = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        f.state.sessionWriteReply = async () => {
          await write.promise;
          return json({}, status);
        };
        const rename = f.page.getByRole('dialog', { name: '重命名会话' });
        if (operation === 'rename') {
          await dialog.getByRole('button', { name: '查看对话' }).click();
          const row = dialog.locator(`[data-row-key="session:${id(1)}"]`);
          await row.hover();
          await row.locator('button[aria-label]').last().click();
          await f.page.getByText('重命名', { exact: true }).click();
          const title = rename.getByRole('textbox', { name: '会话名称' });
          await title.fill('旧账号尚未确认的名字');
          await title.press('Enter');
        } else {
          await f.restoreSession(dialog);
        }
        await expect.poll(() => f.state.sessionWrites.length).toBe(1);
        if (reopen) {
          await dialog.getByRole('button', { name: '关闭归档' }).click();
          await dialog.waitFor({ state: 'hidden' });
        }
        f.state.sessionTitles.set(id(1), '续租账号可以读取的归档会话');
        await f.page.evaluate(() =>
          window.dispatchEvent(new Event('test-renew-account')),
        );
        await rename.waitFor({ state: 'hidden' });
        if (reopen) {
          await f.page.getByRole('button', { name: '查看归档' }).click();
          await dialog.getByRole('tab', { name: '对话', exact: true }).click();
        }
        if (operation === 'restore') await f.showSessionRow(dialog);
        const row = dialog.getByText('续租账号可以读取的归档会话', {
          exact: true,
        });
        await row.waitFor();
        const accounts = f.state.sessionReads.map(({ account }) => account);
        expect(accounts[0]).toBe(id(92));
        const renewedReads = accounts.slice(1);
        expect(renewedReads.length).toBeGreaterThan(0);
        expect(new Set(renewedReads)).toEqual(new Set([id(93)]));
        const patch = f.page.waitForResponse(
          (response) => response.request().method() === 'PATCH',
        );
        write.release();
        expect((await patch).status()).toBe(status);
        await expect
          .poll(() =>
            f.page.evaluate(() => {
              window.dispatchEvent(new Event('test-seal-account'));
              return document.getElementById('app')?.dataset.writeIdle;
            }),
          )
          .toBe('true');
        expect(await row.isVisible()).toBe(true);
        expect(await f.page.locator('#app[hidden], #app[inert]').count()).toBe(
          0,
        );
        expect(new URL(f.page.url()).pathname).toBe('/login-scope');
        expect(await dialog.getByRole('alert').count()).toBe(0);
        expect(f.state.sessionReads.map(({ account }) => account)).toEqual(
          accounts,
        );
      } finally {
        write.release();
        await f.close();
      }
    },
  );

  it('retires the current account on a 401 after its archive dialog closed', async () => {
    const f = await fixture({
      loginScope: true,
      accountGuard: true,
      carrier: true,
      sessionArchived: true,
    });
    const write = gate();
    try {
      const dialog = f.page.getByRole('dialog', { name: '已归档' });
      f.state.sessionWriteReply = async () => {
        await write.promise;
        return json({}, 401);
      };
      await f.restoreSession(dialog);
      await expect.poll(() => f.state.sessionWrites.length).toBe(1);
      await dialog.getByRole('button', { name: '关闭归档' }).click();
      await dialog.waitFor({ state: 'hidden' });
      write.release();
      await f.page
        .locator('#app[data-signed-out="true"][inert][hidden]')
        .waitFor({ state: 'attached' });
      expect(new URL(f.page.url()).pathname).toBe('/login-scope');
    } finally {
      write.release();
      await f.close();
    }
  });

  it.each([false, true])(
    'discards the old employee confirmation on account renewal (pending=%s)',
    async (pending) => {
      const f = await fixture({
        loginScope: true,
        confirmationScope: true,
        carrier: true,
        holdWrite: pending,
      });
      try {
        const confirm = await f.begin();
        if (pending) {
          f.state.lifecycleStatus = 409;
          await confirm
            .getByRole('button', { name: '归档', exact: true })
            .click();
          await expect.poll(() => f.state.writes.length).toBe(1);
        }
        const aborted = pending
          ? f.page.waitForEvent('requestfailed', {
              predicate: (request) =>
                new URL(request.url()).pathname.endsWith('/lifecycle'),
              timeout: 4000,
            })
          : undefined;
        await f.page.evaluate(() =>
          window.dispatchEvent(new Event('test-renew-account')),
        );
        await confirm.waitFor({ state: 'hidden' });
        if (aborted)
          expect((await aborted).failure()?.errorText).toContain('ERR_ABORTED');
        f.releaseWrite();
        await f.begin();
        expect(f.state.writes).toHaveLength(pending ? 1 : 0);
        expect(f.state.historyReads).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([403, 503])(
    'settles a lifecycle 409 when the employee readback returns %i',
    async (status) => {
      const f = await fixture({
        loginScope: true,
        confirmationScope: true,
        accountGuard: true,
      });
      try {
        const confirm = await f.begin();
        const reads = f.state.selectedReads;
        f.state.failWrite = true;
        f.state.employeeReply = async () => json({}, status);
        await confirm
          .getByRole('button', { name: '归档', exact: true })
          .click();
        await confirm
          .getByRole('button', { name: '重试', exact: true })
          .waitFor();
        await expect
          .poll(() =>
            f.page.evaluate(() => {
              window.dispatchEvent(new Event('test-seal-account'));
              return document.getElementById('app')?.dataset.writeIdle;
            }),
          )
          .toBe('true');
        expect(f.state.writes).toHaveLength(1);
        expect(f.state.selectedReads).toBe(reads + 1);
        expect(f.state.historyReads).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('reopens details with the renewed account before confirming its current revision', async () => {
    const f = await fixture({
      loginScope: true,
      confirmationScope: true,
      carrier: true,
    });
    const currentRead = gate();
    try {
      const original = await f.openDetails();
      expect(f.state.contentAccounts).toEqual([id(92)]);
      await original.getByRole('button', { name: '关闭', exact: true }).click();
      const sameAccount = await f.openDetails();
      expect(f.state.contentAccounts).toEqual([id(92)]);
      await sameAccount
        .getByRole('button', { name: '归档这个员工', exact: true })
        .click();
      await f.page.getByRole('dialog', { name: '归档“流程哥”？' }).waitFor();

      const current = f.state.instances[1]!;
      current.revision += 2;
      const revision = current.revision;
      current.profile.name = '续租后的流程哥';
      f.state.contentGate = currentRead.promise;
      await f.page.evaluate(() =>
        window.dispatchEvent(new Event('test-renew-account')),
      );
      await f.page
        .getByRole('button', { name: '查看流程哥详情', exact: true })
        .click();
      await expect
        .poll(() => f.state.contentAccounts)
        .toEqual([id(92), id(93)]);
      expect(
        await f.page
          .getByRole('heading', { name: '流程哥', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await f.page.getByRole('button', { name: '归档这个员工' }).count(),
      ).toBe(0);
      currentRead.release();

      const details = f.page.getByRole('dialog', {
        name: '续租后的流程哥员工详情',
      });
      await details.getByRole('button', { name: '归档这个员工' }).click();
      const confirm = f.page.getByRole('dialog', {
        name: '归档“续租后的流程哥”？',
      });
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await confirm.waitFor({ state: 'hidden' });
      expect(f.state.employeeWriteAccounts).toEqual([id(93)]);
      expect(f.state.writes.map(({ body }) => body.expectedRevision)).toEqual([
        revision,
      ]);
      expect(current.archivedAt).toBe(now);
      expect(f.state.historyReads).toEqual([]);
    } finally {
      currentRead.release();
      await f.close();
    }
  });

  it('revalidates employee history when only the account carrier changes', async () => {
    const f = await fixture({
      loginScope: true,
      carrier: true,
      archived: true,
    });
    const old = gate();
    const current = gate();
    try {
      const dialog = f.page.getByRole('dialog', {
        name: '已归档',
        exact: true,
      });
      const previous = dialog.getByRole('heading', {
        name: '流程哥',
        exact: true,
      });
      await previous.waitFor();
      f.state.historyReply = async (account) => {
        if (account === id(92)) {
          await old.promise;
          return json({}, 404);
        }
        await current.promise;
        const refreshed = instance(17, true);
        refreshed.profile.name = '续租账号的归档员工';
        return json({
          instances: [refreshed],
          restorableInstances: [refreshed],
          nextBeforeId: null,
        });
      };
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect
        .poll(() => f.state.historyAccounts)
        .toEqual([id(92), id(92)]);
      const aborted = f.page.waitForEvent('requestfailed', {
        predicate: (request) =>
          new URL(request.url()).pathname === '/api/v1/employee-instances' &&
          request.headers()['x-allrice-account-id'] === id(92),
      });
      await f.page.evaluate(() =>
        window.dispatchEvent(new Event('test-renew-account')),
      );
      await Promise.all([
        aborted,
        dialog.getByRole('status', { name: '正在读取归档员工' }).waitFor(),
      ]);
      expect(await previous.count()).toBe(0);
      old.release();
      current.release();
      await dialog
        .getByRole('heading', { name: '续租账号的归档员工', exact: true })
        .waitFor();
      expect(f.state.historyAccounts).toEqual([id(92), id(92), id(93)]);
      expect(await dialog.getByRole('alert').count()).toBe(0);
    } finally {
      old.release();
      current.release();
      await f.close();
    }
  });

  it.each(['restore', 'readback', 'rename'] as const)(
    'routes a %s 401 through account retirement before generic navigation',
    async (operation) => {
      const f = await fixture({
        loginScope: true,
        accountGuard: true,
        archived: operation === 'rename',
        sessionArchived: operation !== 'rename',
      });
      try {
        const dialog = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        f.state.sessionWriteReply = async () =>
          json({}, operation === 'readback' ? 503 : 401);
        if (operation === 'readback') f.state.sessionReadbackStatus = 401;
        if (operation === 'rename') {
          await dialog
            .getByRole('button', { name: '查看对话', exact: true })
            .click();
          const row = dialog.locator(`[data-row-key="session:${id(1)}"]`);
          await row.hover();
          await row.locator('button[aria-label]').last().click();
          await f.page.getByText('重命名', { exact: true }).click();
          const rename = f.page.getByRole('dialog', {
            name: '重命名会话',
            exact: true,
          });
          const title = rename.getByRole('textbox', { name: '会话名称' });
          await title.fill('尚未确认的名字');
          await title.press('Enter');
        } else {
          await f.restoreSession(dialog);
        }
        const retired = f.page.locator(
          '#app[data-signed-out="true"][inert][hidden]',
        );
        await retired.waitFor({ state: 'attached' });
        expect(new URL(f.page.url()).pathname).toBe('/login-scope');
        expect(await dialog.isVisible()).toBe(false);
        await expect
          .poll(() =>
            f.page.evaluate(() => {
              window.dispatchEvent(new Event('test-seal-account'));
              return document.getElementById('app')?.dataset.writeIdle;
            }),
          )
          .toBe(operation === 'readback' ? 'false' : 'true');
        expect(f.state.sessionWrites).toHaveLength(1);
        expect(f.state.sessionWriteLogins).toEqual([id(90)]);
        expect(f.state.sessionReadbacks).toBe(operation === 'readback' ? 1 : 0);
      } finally {
        await f.close();
      }
    },
  );

  it.each([
    'session-list',
    'employee-history',
    'employee-instance',
    'employee-lifecycle',
  ] as const)(
    'uses the account retirement callback for a %s 401',
    async (operation) => {
      const f = await fixture({
        loginScope: true,
        accountGuard: true,
        archived: true,
        sessionArchived: true,
      });
      const write = gate();
      const history = gate();
      try {
        const dialog = f.page.getByRole('dialog', {
          name: '已归档',
          exact: true,
        });
        const restore = dialog.getByRole('button', {
          name: '恢复员工',
          exact: true,
        });
        await restore.waitFor();
        let aborted: Promise<unknown> | undefined;
        if (operation === 'session-list') {
          f.state.sessionReply = async () => json({}, 401);
          await dialog.getByRole('tab', { name: '对话', exact: true }).click();
        } else if (operation === 'employee-history') {
          f.state.historyReply = async () => json({}, 401);
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        } else if (operation === 'employee-instance') {
          f.state.employeeReply = async () => json({}, 401);
          await restore.click();
        } else {
          f.state.lifecycleStatus = 401;
          f.state.heldWrite = write.promise;
          await restore.click();
          await expect.poll(() => f.state.writes.length).toBe(1);
          f.state.heldHistory = history.promise;
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await expect.poll(() => f.state.historyReads.length).toBe(2);
          aborted = f.page
            .waitForEvent('requestfailed', {
              predicate: (request) =>
                new URL(request.url()).pathname ===
                '/api/v1/employee-instances',
              timeout: 4000,
            })
            .then((request) =>
              expect(request.failure()?.errorText).toContain('ERR_ABORTED'),
            );
          write.release();
        }
        const retired = f.page.locator(
          '#app[data-signed-out="true"][inert][hidden]',
        );
        await Promise.all([retired.waitFor({ state: 'attached' }), aborted]);
        expect(new URL(f.page.url()).pathname).toBe('/login-scope');
        expect(await dialog.isVisible()).toBe(false);
        expect(f.state.writes).toHaveLength(
          operation === 'employee-lifecycle' ? 1 : 0,
        );
        expect(f.state.selectedReads).toBe(
          operation === 'employee-lifecycle' ||
            operation === 'employee-instance'
            ? 1
            : 0,
        );
        expect(f.state.historyReads).toHaveLength(
          operation === 'employee-lifecycle' || operation === 'employee-history'
            ? 2
            : 1,
        );
        expect(f.state.sessionReads).toHaveLength(
          operation === 'session-list' ? 1 : 0,
        );
        await expect
          .poll(() =>
            f.page.evaluate(() => {
              window.dispatchEvent(new Event('test-seal-account'));
              return document.getElementById('app')?.dataset.writeIdle;
            }),
          )
          .toBe('true');
      } finally {
        write.release();
        history.release();
        await f.close();
      }
    },
  );

  it('keeps archive authorization denied even if a forbidden write could be read back as archived', async () => {
    const f = await fixture();
    try {
      const confirm = await f.begin();
      const reads = f.state.selectedReads;
      f.state.lifecycleStatus = 403;
      f.state.employeeReply = async () =>
        json({ instance: instance(17, true) });
      await confirm.getByRole('button', { name: '归档', exact: true }).click();
      await confirm
        .getByRole('alert')
        .filter({ hasText: '没有权限，如需使用请联系管理员' })
        .waitFor();
      expect(f.state.selectedReads).toBe(reads);
      expect(f.state.historyReads).toEqual([]);
      expect(f.state.writes).toHaveLength(1);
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
        if (reason === 'withdrawn')
          expect(f.state.selectedReads).toBe(reads + 1);
        else expect(f.state.selectedReads).toBeGreaterThanOrEqual(reads + 2);
        expect(f.state.writes).toHaveLength(1);
        expect(f.state.instances[1]!.archivedAt).toBe(now);
        await dialog.getByRole('tab', { name: '对话', exact: true }).click();
        await dialog.getByText('保留的员工旧对话', { exact: true }).waitFor();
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
});
