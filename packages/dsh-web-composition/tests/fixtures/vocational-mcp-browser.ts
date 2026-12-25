import {
  McpServiceAppKeySchema,
  McpServiceDirectoryResponseSchema,
  McpServiceDisconnectRequestSchema,
  McpServiceEmployeesRequestSchema,
  McpServiceEmployeesResponseSchema,
  mcpServiceCatalog,
  mcpServiceScopeHeaders,
  type McpServiceAppKey,
  type McpServiceEmployeesRequest,
} from '@allrice/contracts/mcp-services';
import type { Locator, Page } from 'playwright-core';
import { expect } from 'vitest';

type OAuthBehavior =
  'completed' | 'cancelled' | 'closed' | 'insecure' | 'unchanged' | 'failed';

type FixtureEmployee = { employeeInstanceId: string; displayName: string };

export async function installVocationalMcpFixture(
  page: Page,
  scope: {
    origin: string;
    organizationId: string;
    personId: string;
    workspaceId: string;
    loginSessionId: string;
  },
  employees: readonly FixtureEmployee[],
) {
  const path = '/api/v1/me/mcp-services';
  const provider = 'https://mcp-oauth.invalid/authorize';
  const callback = new URL('/mcp-oauth-fixture', scope.origin);
  const releaseCallback = new URL('/mcp-oauth-fixture/complete', scope.origin);
  const navigation: string[] = [];
  const generations = new Map<McpServiceAppKey, number>();
  const active = new Set<McpServiceAppKey>();
  const labels = new Map<McpServiceAppKey, string>();
  let roster = [...employees];
  const eligible = new Set(
    roster.map(({ employeeInstanceId }) => employeeInstanceId),
  );
  const exclusions = new Map<McpServiceAppKey, Set<string>>();
  const puts: { app: McpServiceAppKey; body: McpServiceEmployeesRequest }[] =
    [];
  const reads = new Map<McpServiceAppKey, number>();
  const deletes: { app: McpServiceAppKey; generation: number }[] = [];
  let directoryReads = 0;
  let feishuConfigured = true;
  let feishuNeedsGrant = false;
  const needsGrant = (app: McpServiceAppKey) =>
    app === 'feishu' && feishuNeedsGrant;
  let authorizationBehavior: OAuthBehavior = 'completed';
  let authorizationClick: Promise<void> | undefined;
  let afterWrite: (() => void) | undefined;
  let loseWriteReceipt = false;
  const failedEmployeeReads = new Set<McpServiceAppKey>();
  let pendingWrite: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const pendingReads = new Map<
    McpServiceAppKey,
    {
      started: ReturnType<typeof Promise.withResolvers<void>>;
      release: ReturnType<typeof Promise.withResolvers<void>>;
      providerDenied: boolean;
    }
  >();

  await page.context().route(
    (url) => url.origin + url.pathname === provider,
    (route) => {
      const target = new URL(callback);
      target.search = new URL(route.request().url()).search;
      navigation.push('provider');
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><script>
window.opener.postMessage({ type: 'allrice:mcp-services:oauth-completed', result: 'completed' }, ${JSON.stringify(scope.origin)});
location.replace(${JSON.stringify(target.href)});
</script>`,
      });
    },
  );
  await page.context().route(releaseCallback.href, async (route) => {
    // Keep the popup alive until Playwright has acknowledged the click.
    await authorizationClick;
    await route.fulfill({ status: 204 });
  });
  await page.context().route(
    (url) =>
      url.origin === callback.origin && url.pathname === callback.pathname,
    (route) => {
      navigation.push('callback');
      const params = new URL(route.request().url()).searchParams;
      const app = McpServiceAppKeySchema.parse(params.get('app'));
      const result = params.get('result');
      if (result === 'completed') {
        active.add(app);
        if (app === 'feishu') feishuNeedsGrant = false;
        generations.set(app, (generations.get(app) ?? 0) + 1);
      }
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><button id="complete">${result === 'cancelled' ? '取消授权' : '完成授权'}</button>
<script>
document.getElementById('complete').onclick = async () => {
  const release = await fetch(${JSON.stringify(releaseCallback.href)}, { method: 'POST' });
  if (!release.ok) return;
  window.opener.postMessage({ type: 'allrice:mcp-services:oauth-completed', result: ${JSON.stringify(result === 'unchanged' ? 'completed' : result)} }, location.origin);
  window.close();
};
</script>`,
      });
    },
  );
  await page.route(
    (url) =>
      url.origin === scope.origin &&
      (url.pathname === path || url.pathname.startsWith(path + '/')),
    async (route) => {
      const request = route.request();
      const method = request.method();
      const headers = request.headers();
      expect(headers).toMatchObject({
        [mcpServiceScopeHeaders.organization]: scope.organizationId,
        [mcpServiceScopeHeaders.expectedOrganization]: scope.organizationId,
        [mcpServiceScopeHeaders.workspace]: scope.workspaceId,
        [mcpServiceScopeHeaders.expectedWorkspace]: scope.workspaceId,
        [mcpServiceScopeHeaders.expectedViewer]: scope.personId,
        [mcpServiceScopeHeaders.expectedSession]: scope.loginSessionId,
      });
      const [key, child] = new URL(request.url()).pathname
        .slice(path.length + 1)
        .split('/');
      if (!key) {
        expect(method).toBe('GET');
        directoryReads++;
        return route.fulfill({
          json: McpServiceDirectoryResponseSchema.parse({
            services: mcpServiceCatalog
              .filter(({ appKey }) => appKey !== 'feishu' || feishuConfigured)
              .map((metadata) => {
                const { appKey } = metadata;
                const generation = generations.get(appKey) ?? 0;
                return {
                  ...metadata,
                  status: active.has(appKey)
                    ? needsGrant(appKey)
                      ? 'expired'
                      : 'active'
                    : generation > 0
                      ? 'revoked'
                      : 'not_connected',
                  externalAccountLabel: active.has(appKey)
                    ? (labels.get(appKey) ?? 'Snow Workspace')
                    : null,
                  connectionGeneration: generation,
                  remoteCleanupPending: generation > 0 && !active.has(appKey),
                };
              }),
          }),
        });
      }

      const app = McpServiceAppKeySchema.parse(key);
      if (child === 'connect') {
        expect(method).toBe('POST');
        expect(request.postDataJSON()).toEqual({});
        if (app === 'feishu' && !feishuConfigured)
          return route.fulfill({
            status: 403,
            json: { code: 'MCP_PROVIDER_NOT_CONFIGURED' },
          });
        navigation.push('connect ' + app);
        const result = authorizationBehavior;
        authorizationBehavior = 'completed';
        const authorization = new URL(provider);
        if (result === 'insecure') authorization.protocol = 'http:';
        authorization.searchParams.set('app', app);
        authorization.searchParams.set('result', result);
        return route.fulfill({
          json: {
            authorizationUrl: authorization.href,
            // The enclosing browser case advances its clock to age cached reads.
            expiresAt: new Date(
              await page.evaluate(() => Date.now() + 60_000),
            ).toISOString(),
          },
        });
      }
      if (!child) {
        expect(method).toBe('DELETE');
        const { connectionGeneration } =
          McpServiceDisconnectRequestSchema.parse(request.postDataJSON());
        deletes.push({ app, generation: connectionGeneration });
        if (connectionGeneration !== generations.get(app))
          return route.fulfill({
            status: 409,
            json: { code: 'MCP_CONNECTION_CHANGED' },
          });
        active.delete(app);
        const generation = (generations.get(app) ?? 0) + 1;
        generations.set(app, generation);
        return route.fulfill({
          json: {
            status: 'revoked',
            connectionGeneration: generation,
            remoteCleanup: 'pending',
          },
        });
      }
      expect(child).toBe('employees');
      if (method === 'PUT') {
        expect(active.has(app)).toBe(true);
        const body = McpServiceEmployeesRequestSchema.parse(
          request.postDataJSON(),
        );
        puts.push({ app, body });
        const gate = pendingWrite;
        pendingWrite = undefined;
        if (gate) await gate.promise;
        if (!active.has(app))
          return route.fulfill({
            status: 409,
            json: { code: 'MCP_CONNECTION_REQUIRED' },
          });
        const ids =
          body.scope === 'all' ? [...eligible] : body.employeeInstanceIds;
        if (ids.some((id) => !eligible.has(id)))
          return route.fulfill({
            status: 404,
            json: { code: 'MCP_EMPLOYEE_NOT_FOUND' },
          });
        const excluded = exclusions.get(app) ?? new Set();
        exclusions.set(app, excluded);
        for (const id of ids) {
          if (body.enabled) excluded.delete(id);
          else excluded.add(id);
        }
        afterWrite?.();
        afterWrite = undefined;
        if (loseWriteReceipt) {
          loseWriteReceipt = false;
          failedEmployeeReads.add(app);
          return route.fulfill({
            status: 503,
            json: { code: 'MCP_TEMPORARILY_UNAVAILABLE' },
          });
        }
      } else {
        expect(method).toBe('GET');
        reads.set(app, (reads.get(app) ?? 0) + 1);
        const gate = pendingReads.get(app);
        if (gate) {
          pendingReads.delete(app);
          gate.started.resolve();
          await gate.release.promise;
        }
        if (app === 'feishu' && (!feishuConfigured || gate?.providerDenied))
          return route.fulfill({
            status: 403,
            json: { code: 'MCP_PROVIDER_NOT_CONFIGURED' },
          });
        if (failedEmployeeReads.has(app))
          return route.fulfill({
            status: 503,
            json: { code: 'MCP_TEMPORARILY_UNAVAILABLE' },
          });
      }
      return route.fulfill({
        json: McpServiceEmployeesResponseSchema.parse({
          appKey: app,
          status: active.has(app)
            ? needsGrant(app)
              ? 'expired'
              : 'active'
            : 'revoked',
          employees: roster
            .filter(({ employeeInstanceId }) =>
              eligible.has(employeeInstanceId),
            )
            .map((employee) => ({
              ...employee,
              enabled:
                active.has(app) &&
                !needsGrant(app) &&
                !exclusions.get(app)?.has(employee.employeeInstanceId),
            })),
        }),
      });
    },
  );
  return {
    puts,
    deletes,
    navigation,
    employeeReads: (app: McpServiceAppKey) => reads.get(app) ?? 0,
    directoryReads: () => directoryReads,
    async completeAuthorization(popup: Page, action = '完成授权') {
      const clickFinished = Promise.withResolvers<void>();
      authorizationClick = clickFinished.promise;
      try {
        await Promise.all([
          popup.waitForEvent('close'),
          popup
            .getByRole('button', { name: action, exact: true })
            .click()
            .finally(clickFinished.resolve),
        ]);
      } finally {
        authorizationClick = undefined;
      }
    },
    useAuthorization(behavior: OAuthBehavior) {
      authorizationBehavior = behavior;
    },
    removeFeishuConfiguration() {
      feishuConfigured = false;
    },
    restoreFeishuConfiguration() {
      feishuConfigured = true;
    },
    requireFeishuReauthorization() {
      active.add('feishu');
      feishuNeedsGrant = true;
    },
    revokeConnection(app: McpServiceAppKey) {
      active.delete(app);
      generations.set(app, (generations.get(app) ?? 0) + 1);
    },
    replaceConnection(app: McpServiceAppKey, label: string) {
      generations.set(app, generations.get(app)! + 1);
      labels.set(app, label);
    },
    addEmployee(employee: FixtureEmployee) {
      roster.push(employee);
      eligible.add(employee.employeeInstanceId);
    },
    removeEmployeeFromDirectory(employeeId: string) {
      roster = roster.filter(
        ({ employeeInstanceId }) => employeeInstanceId !== employeeId,
      );
      eligible.delete(employeeId);
    },
    workspaceEmployeeIds: () =>
      roster.map(({ employeeInstanceId }) => employeeInstanceId),
    removeEmployee(employeeId: string) {
      eligible.delete(employeeId);
    },
    restoreEmployee(employeeId: string) {
      eligible.add(employeeId);
    },
    restoreEmployeeSettingAfterWrite(
      app: McpServiceAppKey,
      employeeId: string,
    ) {
      afterWrite = () => exclusions.get(app)?.delete(employeeId);
    },
    loseNextWriteReceipt() {
      loseWriteReceipt = true;
    },
    recoverEmployeeReads(app: McpServiceAppKey) {
      failedEmployeeReads.delete(app);
    },
    holdEmployeeRead(app: McpServiceAppKey, providerDenied = false) {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      pendingReads.set(app, { started, release, providerDenied });
      return { started: started.promise, release: release.resolve };
    },
    holdWrite() {
      const gate = Promise.withResolvers<void>();
      pendingWrite = gate;
      return gate.resolve;
    },
  };
}

export async function exerciseVocationalMcp(
  page: Page,
  shelf: Locator,
  fixture: Awaited<ReturnType<typeof installVocationalMcpFixture>>,
  peer: string,
  screenshots: {
    directory: string;
    employee: string;
    feishuReauthorization(dialog: Locator): Promise<void>;
  },
) {
  const tabs = shelf.getByRole('tablist', { name: '职业技能类型' });
  const mcp = tabs.getByRole('tab', { name: 'MCP 服务', exact: true });
  const employees = tabs.getByRole('tab', { name: /^员工启停 / });
  const card = (name: string) =>
    shelf.getByRole('article', { name, exact: true });
  const dialog = (name: string) =>
    page.getByRole('dialog', { name, exact: true });
  const close = (detail: Locator) =>
    detail.getByRole('button', { name: '关闭', exact: true }).click();
  const openCatalog = () =>
    page.getByRole('button', { name: '职业技能', exact: true }).click();
  async function returnToChat() {
    await shelf.getByRole('button', { name: '返回聊天', exact: true }).click();
    await shelf.waitFor({ state: 'hidden' });
  }
  const ageCache = async () =>
    page.clock.setFixedTime((await page.evaluate(() => Date.now())) + 300_500);
  const updateWorkspace = (detail: {
    writable?: boolean;
    extraThread?: boolean;
    hired?: FixtureEmployee;
    removedEmployeeId?: string;
  }) =>
    page.evaluate((detail) => {
      window.dispatchEvent(
        new CustomEvent('fixture-vocational-directory-update', { detail }),
      );
    }, detail);
  const employeeGroup = shelf.getByRole('region', {
    name: 'MCP 服务',
    exact: true,
  });
  const peerSwitch = employeeGroup.getByRole('switch', {
    name: '产品策划 · Notion',
    exact: true,
  });
  async function selectPeer() {
    await shelf
      .getByRole('tablist', { name: '员工列表' })
      .getByRole('tab', { name: /^产品策划 / })
      .click();
  }
  const selectOwner = () =>
    shelf
      .getByRole('tablist', { name: '员工列表' })
      .getByRole('tab', { name: /^小 A / })
      .click();
  async function openPopup(launcher: Locator, action = '完成授权') {
    const opening = page.waitForEvent('popup');
    await launcher.click();
    const popup = await opening;
    try {
      await popup
        .getByRole('button', { name: action, exact: true })
        .waitFor({ timeout: 7_000 });
    } catch (cause) {
      throw new Error(
        `MCP popup did not render completion. URL: ${popup.url()}. Steps: ${fixture.navigation.join(', ')}`,
        { cause },
      );
    }
    return popup;
  }
  async function authorize(launcher: Locator) {
    const reads = fixture.directoryReads();
    const popup = await openPopup(launcher);
    await page.evaluate(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: location.origin,
          source: window,
          data: {
            type: 'allrice:mcp-services:oauth-completed',
            result: 'completed',
          },
        }),
      ),
    );
    expect(fixture.directoryReads()).toBe(reads);
    await fixture.completeAuthorization(popup);
  }
  async function disconnect(name: string) {
    const detail = dialog(name);
    await detail.getByRole('button', { name: '断开连接', exact: true }).click();
    await dialog(`断开${name}连接？`)
      .getByRole('button', { name: '确认断开', exact: true })
      .click();
    await detail.waitFor();
    await close(detail);
  }

  await mcp.click();
  await card('Notion').waitFor();
  expect(await shelf.getByRole('article').count()).toBe(5);
  expect(
    await shelf
      .getByRole('region', { name: '研发与项目', exact: true })
      .locator('[data-slot="workbench-capability-grid"]')
      .evaluate(
        (grid) => getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      ),
  ).toBe(3);
  const notion = card('Notion');
  const linearConnect = card('Linear').getByRole('button', {
    name: '连接',
    exact: true,
  });
  const refreshConnection = shelf.getByRole('button', {
    name: '刷新连接状态',
    exact: true,
  });
  fixture.useAuthorization('cancelled');
  const cancelled = await openPopup(linearConnect, '取消授权');
  await fixture.completeAuthorization(cancelled, '取消授权');
  const feedback = (text: string) =>
    shelf.getByRole('status').filter({ hasText: text });
  const cancelledNotice = feedback('授权已取消。');
  try {
    await cancelledNotice.waitFor();
  } catch (cause) {
    throw new Error(
      `Cancellation did not reach the MCP directory. Notices: ${await shelf.getByRole('status').allTextContents()}. Navigation: ${fixture.navigation.join(', ')}.`,
      { cause },
    );
  }
  await refreshConnection.click();
  await cancelledNotice.waitFor({ state: 'hidden' });
  fixture.useAuthorization('closed');
  await (await openPopup(linearConnect)).close();
  const closedNotice = feedback('授权结果尚未确认，请刷新连接状态。');
  await closedNotice.waitFor();
  await refreshConnection.click();
  await closedNotice.waitFor({ state: 'hidden' });
  for (const result of ['unchanged', 'failed'] as const) {
    fixture.useAuthorization(result);
    await authorize(linearConnect);
    await closedNotice.waitFor();
    expect(await linearConnect.isEnabled()).toBe(true);
    await refreshConnection.click();
    await closedNotice.waitFor({ state: 'hidden' });
  }
  fixture.useAuthorization('insecure');
  const navigation = fixture.navigation.length;
  await linearConnect.click();
  const invalidNotice = feedback('授权未完成，请刷新连接状态后重试。');
  await invalidNotice.waitFor();
  expect(fixture.navigation.slice(navigation)).toEqual(['connect linear']);
  expect(await linearConnect.isEnabled()).toBe(true);
  await refreshConnection.click();
  await invalidNotice.waitFor({ state: 'hidden' });

  await authorize(notion.getByRole('button', { name: '连接', exact: true }));
  await notion.getByRole('button', { name: '已连接', exact: true }).waitFor();
  await authorize(
    card('飞书').getByRole('button', { name: '连接', exact: true }),
  );
  await card('飞书')
    .getByRole('button', { name: '已连接', exact: true })
    .waitFor();
  await page.screenshot({
    path: screenshots.directory,
    animations: 'disabled',
  });

  await employees.click();
  await selectPeer();
  await peerSwitch.waitFor();
  const feishuSwitch = employeeGroup.getByRole('switch', {
    name: '产品策划 · 飞书',
    exact: true,
  });
  await feishuSwitch.waitFor();
  expect(await employeeGroup.getByRole('switch').count()).toBe(2);
  expect(await feishuSwitch.getAttribute('aria-checked')).toBe('true');
  expect(
    await employeeGroup
      .getByRole('switch', { name: /GitHub|Linear|Google/ })
      .count(),
  ).toBe(0);
  expect(await peerSwitch.getAttribute('aria-checked')).toBe('true');
  await page.screenshot({ path: screenshots.employee, animations: 'disabled' });

  const reads = fixture.employeeReads('notion');
  const directoryReads = fixture.directoryReads();
  const release = fixture.holdWrite();
  const details = dialog('Notion');
  const detailSwitch = details.getByRole('switch', {
    name: '产品策划',
    exact: true,
  });
  try {
    await peerSwitch.click();
    await expect
      .poll(() => fixture.puts)
      .toEqual([
        {
          app: 'notion',
          body: {
            scope: 'selected',
            employeeInstanceIds: [peer],
            enabled: false,
          },
        },
      ]);
    fixture.replaceConnection('notion', 'Reauthorized Workspace');
    await ageCache();
    await mcp.click();
    await notion.getByRole('button', { name: '已连接', exact: true }).click();
    expect(await detailSwitch.getAttribute('aria-checked')).toBe('false');
    await details
      .getByText('已连接 · Reauthorized Workspace', { exact: true })
      .waitFor();
    expect(await detailSwitch.getAttribute('aria-checked')).toBe('false');
    expect(await details.getByText('正在读取员工配置…').count()).toBe(0);
    expect(fixture.directoryReads()).toBeGreaterThan(directoryReads);
    expect(fixture.employeeReads('notion')).toBe(reads);
  } finally {
    release();
  }
  await expect.poll(() => detailSwitch.isEnabled()).toBe(true);
  const releaseFromDetail = fixture.holdWrite();
  const example = mcpServiceCatalog.find(({ appKey }) => appKey === 'notion')!
    .exampleTasks[0]!;
  const exampleButton = () =>
    details.getByRole('button', { name: example, exact: true });
  try {
    await detailSwitch.click();
    await expect
      .poll(() => fixture.puts[1])
      .toEqual({
        app: 'notion',
        body: { scope: 'selected', employeeInstanceIds: [peer], enabled: true },
      });
    expect(await exampleButton().isEnabled()).toBe(false);
    await close(details);
    await employees.click();
    expect(await peerSwitch.getAttribute('aria-checked')).toBe('true');
    expect(
      await employeeGroup.getByText('正在读取 MCP 员工配置…').count(),
    ).toBe(0);
    expect(fixture.employeeReads('notion')).toBe(reads);
    await returnToChat();
    await openCatalog();
    await employees.click();
    await selectPeer();
    expect(await peerSwitch.getAttribute('aria-checked')).toBe('true');
    expect(await peerSwitch.isEnabled()).toBe(false);
    expect(fixture.employeeReads('notion')).toBe(reads);
    await updateWorkspace({ extraThread: true });
    await updateWorkspace({ extraThread: false });
    await expect
      .poll(() => employees.getAttribute('aria-selected'))
      .toBe('false');
    await employees.click();
    await selectPeer();
    await employeeGroup
      .getByText('正在读取 MCP 员工配置…', { exact: true })
      .waitFor();
    expect(await peerSwitch.count()).toBe(0);
    expect(fixture.employeeReads('notion')).toBe(reads);
  } finally {
    releaseFromDetail();
  }
  await expect.poll(() => peerSwitch.isEnabled()).toBe(true);

  await mcp.click();
  await notion.getByRole('button', { name: '已连接', exact: true }).click();
  await authorize(
    details.getByRole('button', { name: '重新授权', exact: true }),
  );
  const all = details.getByRole('checkbox', { name: '全选', exact: true });
  await expect.poll(() => all.isEnabled()).toBe(true);
  fixture.restoreEmployeeSettingAfterWrite('notion', peer);
  await all.click();
  await expect
    .poll(() => fixture.puts[2])
    .toEqual({ app: 'notion', body: { scope: 'all', enabled: false } });
  await expect.poll(() => all.isEnabled()).toBe(true);
  expect(await detailSwitch.getAttribute('aria-checked')).toBe('true');
  await all.click();
  await expect
    .poll(() => fixture.puts[3])
    .toEqual({ app: 'notion', body: { scope: 'all', enabled: true } });
  await expect.poll(() => all.isEnabled()).toBe(true);

  const confirmNotion = dialog('断开Notion连接？');
  await details.getByRole('button', { name: '断开连接', exact: true }).click();
  fixture.replaceConnection('notion', 'New Workspace');
  await confirmNotion
    .getByRole('button', { name: '确认断开', exact: true })
    .click();
  await details.getByText('已连接 · New Workspace', { exact: true }).waitFor();
  expect(await confirmNotion.count()).toBe(0);
  expect(fixture.deletes).toEqual([{ app: 'notion', generation: 3 }]);

  const composer = page.locator(
    '[data-composer-input][contenteditable="true"]',
  );
  await exampleButton().click();
  await details
    .getByText('当前对话有草稿或正在提交，原输入已保留。', { exact: true })
    .waitFor();
  await close(details);
  await expect
    .poll(() =>
      shelf
        .getByRole('heading', { name: '职业技能', exact: true })
        .evaluate((heading) => document.activeElement === heading),
    )
    .toBe(true);
  await notion.getByRole('button', { name: '已连接', exact: true }).click();
  await close(details);
  await expect
    .poll(() =>
      notion
        .getByRole('button', { name: '已连接', exact: true })
        .evaluate((button) => document.activeElement === button),
    )
    .toBe(true);
  await returnToChat();
  const originalDraft = await composer.innerText();
  expect(originalDraft).toBe('请保留这段原输入。');
  await composer.press('ControlOrMeta+a');
  await composer.press('Backspace');
  await expect.poll(async () => (await composer.innerText()).trim()).toBe('');
  await openCatalog();
  await mcp.click();
  await notion.getByRole('button', { name: '已连接', exact: true }).click();
  await exampleButton().click();
  await shelf.waitFor({ state: 'hidden' });
  await expect.poll(() => composer.innerText()).toBe(example);
  await composer.fill(originalDraft);
  await openCatalog();

  await employees.click();
  await selectOwner();
  const ownerNotion = employeeGroup.getByRole('switch', {
    name: '小 A · Notion',
    exact: true,
  });
  const ownerFeishu = employeeGroup.getByRole('switch', {
    name: '小 A · 飞书',
    exact: true,
  });
  await ownerFeishu.waitFor();
  await expect.poll(() => ownerNotion.isEnabled()).toBe(true);
  await updateWorkspace({ writable: false });
  await expect
    .poll(() => employees.getAttribute('aria-selected'))
    .toBe('false');
  await employees.click();
  await selectOwner();
  await ownerNotion.waitFor();
  expect(await ownerNotion.isEnabled()).toBe(false);
  await updateWorkspace({ writable: true });
  await expect
    .poll(() => employees.getAttribute('aria-selected'))
    .toBe('false');
  await employees.click();
  await selectOwner();
  await expect.poll(() => ownerNotion.isEnabled()).toBe(true);

  fixture.loseNextWriteReceipt();
  await ownerNotion.click();
  await employeeGroup
    .getByRole('alert')
    .filter({ hasText: '部分 MCP 员工配置读取失败' })
    .waitFor();
  expect(await ownerNotion.count()).toBe(0);
  await returnToChat();
  fixture.recoverEmployeeReads('notion');
  await openCatalog();
  await employees.click();
  await selectOwner();
  await ownerNotion.waitFor();
  expect(await ownerNotion.getAttribute('aria-checked')).toBe('false');

  const feishuReadsBeforeShrink = fixture.employeeReads('feishu');
  fixture.removeEmployee(peer);
  await ownerNotion.click();
  await expect.poll(() => ownerNotion.isEnabled()).toBe(true);
  await ownerFeishu.waitFor();
  await selectPeer();
  expect(await peerSwitch.count()).toBe(0);
  expect(await feishuSwitch.count()).toBe(0);
  expect(fixture.employeeReads('feishu')).toBeGreaterThan(
    feishuReadsBeforeShrink,
  );

  fixture.restoreEmployee(peer);
  await ageCache();
  await mcp.click();
  await employees.click();
  await selectPeer();
  await peerSwitch.waitFor();
  await feishuSwitch.waitFor();
  fixture.removeEmployee(peer);
  await peerSwitch.click();
  await peerSwitch.waitFor({ state: 'detached' });
  await feishuSwitch.waitFor({ state: 'detached' });
  await employeeGroup
    .getByText('当前员工暂无可分配的 MCP 服务。', { exact: true })
    .waitFor();

  const recruited = {
    employeeInstanceId: 'd3020000-0000-4000-8000-000000000099',
    displayName: '新招募员工',
  };
  const readsBeforeHire = fixture.employeeReads('notion');
  fixture.addEmployee(recruited);
  await updateWorkspace({ hired: recruited });
  await shelf
    .getByRole('tablist', { name: '员工列表' })
    .getByRole('tab', { name: /^新招募员工 / })
    .click();
  const recruitedSwitch = employeeGroup.getByRole('switch', {
    name: '新招募员工 · Notion',
    exact: true,
  });
  await recruitedSwitch.waitFor();
  expect(fixture.employeeReads('notion')).toBeGreaterThan(readsBeforeHire);
  expect(await recruitedSwitch.getAttribute('aria-checked')).toBe('true');
  await recruitedSwitch.click();
  await expect
    .poll(() => fixture.puts.at(-1))
    .toEqual({
      app: 'notion',
      body: {
        scope: 'selected',
        employeeInstanceIds: [recruited.employeeInstanceId],
        enabled: false,
      },
    });
  await expect.poll(() => recruitedSwitch.isEnabled()).toBe(true);

  await mcp.click();
  await notion.getByRole('button', { name: '已连接', exact: true }).click();
  expect(
    await details
      .getByRole('switch', { name: recruited.displayName, exact: true })
      .getAttribute('aria-checked'),
  ).toBe('false');
  await disconnect('Notion');
  await employees.click();
  await selectOwner();
  await ownerFeishu.waitFor();
  expect(await ownerNotion.count()).toBe(0);

  const feishuCard = card('飞书');
  const linkedFeishu = feishuCard.getByRole('button', {
    name: '已连接',
    exact: true,
  });
  const feishu = dialog('飞书');
  const reconnectFeishu = feishu.getByRole('button', {
    name: '重新授权',
    exact: true,
  });
  const connectFeishu = feishuCard.getByRole('button', {
    name: '连接',
    exact: true,
  });
  const writesBeforeRevoke = fixture.puts.length;
  const revokeWrite = fixture.holdWrite();
  try {
    await ownerFeishu.click();
    await expect.poll(() => fixture.puts.length).toBe(writesBeforeRevoke + 1);
    await returnToChat();
    const failure = page.waitForResponse(
      (reply) =>
        new URL(reply.url()).pathname.endsWith(
          '/mcp-services/feishu/employees',
        ) &&
        reply.request().method() === 'PUT' &&
        reply.status() === 409,
    );
    fixture.revokeConnection('feishu');
    revokeWrite();
    expect(await (await failure).json()).toEqual({
      code: 'MCP_CONNECTION_REQUIRED',
    });
  } finally {
    revokeWrite();
  }
  await openCatalog();
  await mcp.click();
  await connectFeishu.click();
  expect(await linkedFeishu.count()).toBe(0);
  await authorize(reconnectFeishu);
  await feishu.getByRole('switch', { name: '小 A', exact: true }).waitFor();

  const feishuReply = (status: number) =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith(
          '/mcp-services/feishu/employees',
        ) && response.status() === status,
    );
  const inactive = fixture.holdEmployeeRead('feishu');
  try {
    await authorize(reconnectFeishu);
    await inactive.started;
    await close(feishu);
    await returnToChat();
    const revoked = feishuReply(200);
    fixture.revokeConnection('feishu');
    inactive.release();
    expect(await (await revoked).json()).toMatchObject({ status: 'revoked' });
  } finally {
    inactive.release();
  }
  await openCatalog();
  await mcp.click();
  await connectFeishu.waitFor();
  expect(await linkedFeishu.count()).toBe(0);

  await connectFeishu.click();
  fixture.removeFeishuConfiguration();
  await reconnectFeishu.click();
  await feishuCard.waitFor({ state: 'detached' });
  await feedback('此服务的授权配置已变化。').waitFor();
  fixture.restoreFeishuConfiguration();
  fixture.requireFeishuReauthorization();
  await refreshConnection.click();
  const renewFeishu = feishuCard.getByRole('button', {
    name: '重新授权',
    exact: true,
  });
  await renewFeishu.waitFor();
  expect(await feishu.count()).toBe(0);
  expect(await linkedFeishu.count()).toBe(0);
  await renewFeishu.click();
  await feishu
    .getByText('请重新授权飞书业务权限，员工才能使用飞书工具。', {
      exact: true,
    })
    .waitFor();
  expect(await feishu.getByRole('switch').count()).toBe(0);
  await screenshots.feishuReauthorization(feishu);
  await authorize(reconnectFeishu);
  await feishu.getByRole('switch', { name: '小 A', exact: true }).waitFor();

  async function replaceFeishuAuthorization(label: string) {
    await feishu.getByRole('button', { name: '断开连接', exact: true }).click();
    fixture.replaceConnection('feishu', label);
    await dialog('断开飞书连接？')
      .getByRole('button', { name: '确认断开', exact: true })
      .click();
    await feishu.getByText(`已连接 · ${label}`, { exact: true }).waitFor();
  }
  const obsoleteDenial = fixture.holdEmployeeRead('feishu', true);
  try {
    await authorize(reconnectFeishu);
    await obsoleteDenial.started;
    await replaceFeishuAuthorization('Restored Feishu');
    const directoryReadsBeforeDenial = fixture.directoryReads();
    const denied = feishuReply(403);
    obsoleteDenial.release();
    await (await denied).finished();
    await expect
      .poll(fixture.directoryReads)
      .toBeGreaterThan(directoryReadsBeforeDenial);
    await feishu
      .getByText('已连接 · Restored Feishu', { exact: true })
      .waitFor();
    await feishu.getByRole('switch', { name: '小 A', exact: true }).waitFor();
  } finally {
    obsoleteDenial.release();
  }

  const late = fixture.holdEmployeeRead('feishu');
  try {
    await authorize(reconnectFeishu);
    await late.started;
    await replaceFeishuAuthorization('Renewed Feishu');
    await close(feishu);
    await returnToChat();
    const denied = feishuReply(403);
    fixture.removeFeishuConfiguration();
    late.release();
    await (await denied).finished();
  } finally {
    late.release();
  }
  const staleCard = await page.evaluateHandle(() => {
    const observation = {
      seen: false,
      observer: new MutationObserver(() => {
        if (document.querySelector('article[aria-label="飞书"]'))
          observation.seen = true;
      }),
    };
    observation.observer.observe(document.body, {
      childList: true,
      subtree: true,
    });
    return observation;
  });
  await openCatalog();
  await mcp.click();
  await notion.waitFor();
  expect(
    await staleCard.evaluate(({ seen, observer }) => {
      observer.disconnect();
      return seen;
    }),
  ).toBe(false);
  await staleCard.dispose();
  await card('飞书').waitFor({ state: 'detached' });
  expect(await shelf.getByRole('article').count()).toBe(4);
  expect(
    await shelf
      .getByRole('heading', { name: '协作与文档 1', exact: true })
      .count(),
  ).toBe(1);
  await employees.click();
  expect(await employeeGroup.count()).toBe(0);
  await selectOwner();
  fixture.removeEmployeeFromDirectory(recruited.employeeInstanceId);
  await updateWorkspace({ removedEmployeeId: recruited.employeeInstanceId });
}
