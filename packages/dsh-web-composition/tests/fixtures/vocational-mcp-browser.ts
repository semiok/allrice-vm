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

export async function installVocationalMcpFixture(
  page: Page,
  scope: {
    origin: string;
    organizationId: string;
    personId: string;
    workspaceId: string;
    loginSessionId: string;
  },
  employees: readonly { employeeInstanceId: string; displayName: string }[],
) {
  const path = '/api/v1/me/mcp-services';
  const provider = 'https://mcp-oauth.invalid/authorize';
  const callback = new URL('/mcp-oauth-fixture', scope.origin);
  const navigation: string[] = [];
  const generations = new Map<McpServiceAppKey, number>();
  const active = new Set<McpServiceAppKey>();
  const exclusions = new Map<McpServiceAppKey, Set<string>>();
  const puts: { app: McpServiceAppKey; body: McpServiceEmployeesRequest }[] =
    [];
  const reads = new Map<McpServiceAppKey, number>();
  let directoryReads = 0;
  let feishuConfigured = true;
  let pendingWrite: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  await page.context().route(
    (url) => url.origin + url.pathname === provider,
    (route) => {
      const target = new URL(callback);
      target.search = new URL(route.request().url()).search;
      navigation.push('provider');
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><script>location.replace(${JSON.stringify(target.href)})</script>`,
      });
    },
  );
  await page.context().route(
    (url) =>
      url.origin === callback.origin && url.pathname === callback.pathname,
    (route) => {
      navigation.push('callback');
      const app = McpServiceAppKeySchema.parse(
        new URL(route.request().url()).searchParams.get('app'),
      );
      active.add(app);
      generations.set(app, (generations.get(app) ?? 0) + 1);
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><button id="complete">完成授权</button>
<script>
document.getElementById('complete').onclick = () => {
  window.opener.postMessage({ type: 'allrice:mcp-services:oauth-completed', result: 'completed' }, location.origin);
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
                    ? 'active'
                    : generation > 0
                      ? 'revoked'
                      : 'not_connected',
                  externalAccountLabel: active.has(appKey)
                    ? 'Snow Workspace'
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
        return route.fulfill({
          json: {
            authorizationUrl: `${provider}?app=${app}`,
            // The enclosing browser case advances its clock to age cached reads.
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
        });
      }
      if (!child) {
        expect(method).toBe('DELETE');
        expect(
          McpServiceDisconnectRequestSchema.parse(request.postDataJSON()),
        ).toEqual({
          connectionGeneration: generations.get(app),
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
      expect(active.has(app)).toBe(true);
      if (method === 'PUT') {
        const body = McpServiceEmployeesRequestSchema.parse(
          request.postDataJSON(),
        );
        puts.push({ app, body });
        const gate = pendingWrite;
        pendingWrite = undefined;
        if (gate) await gate.promise;
        const excluded = exclusions.get(app) ?? new Set();
        exclusions.set(app, excluded);
        const ids =
          body.scope === 'all'
            ? employees.map(({ employeeInstanceId }) => employeeInstanceId)
            : body.employeeInstanceIds;
        for (const id of ids) {
          if (body.enabled) excluded.delete(id);
          else excluded.add(id);
        }
      } else {
        expect(method).toBe('GET');
        reads.set(app, (reads.get(app) ?? 0) + 1);
      }
      return route.fulfill({
        json: McpServiceEmployeesResponseSchema.parse({
          appKey: app,
          status: 'active',
          employees: employees.map((employee) => ({
            ...employee,
            enabled: !exclusions.get(app)?.has(employee.employeeInstanceId),
          })),
        }),
      });
    },
  );
  return {
    puts,
    navigation,
    employeeReads: (app: McpServiceAppKey) => reads.get(app) ?? 0,
    directoryReads: () => directoryReads,
    removeFeishuConfiguration() {
      feishuConfigured = false;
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
  screenshots: { directory: string; employee: string },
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
  async function authorize(launcher: Locator) {
    const opening = page.waitForEvent('popup');
    await launcher.click();
    const popup = await opening;
    try {
      await popup
        .getByRole('button', { name: '完成授权', exact: true })
        .waitFor({ timeout: 7_000 });
    } catch (cause) {
      throw new Error(
        `MCP popup did not render completion. URL: ${popup.url()}. Steps: ${fixture.navigation.join(', ')}`,
        { cause },
      );
    }
    const reads = fixture.directoryReads();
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
    await popup.getByRole('button', { name: '完成授权', exact: true }).click();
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
    await mcp.click();
    await notion.getByRole('button', { name: '已连接', exact: true }).click();
    expect(await detailSwitch.getAttribute('aria-checked')).toBe('false');
    expect(await details.getByText('正在读取员工配置…').count()).toBe(0);
    expect(fixture.employeeReads('notion')).toBe(reads);
  } finally {
    release();
  }
  await expect.poll(() => detailSwitch.isEnabled()).toBe(true);
  await detailSwitch.click();
  await expect
    .poll(() => fixture.puts[1])
    .toEqual({
      app: 'notion',
      body: { scope: 'selected', employeeInstanceIds: [peer], enabled: true },
    });
  await close(details);
  await employees.click();
  expect(await peerSwitch.getAttribute('aria-checked')).toBe('true');
  expect(await employeeGroup.getByText('正在读取 MCP 员工配置…').count()).toBe(
    0,
  );
  expect(fixture.employeeReads('notion')).toBe(reads);

  await mcp.click();
  await notion.getByRole('button', { name: '已连接', exact: true }).click();
  await authorize(
    details.getByRole('button', { name: '重新授权', exact: true }),
  );
  const all = details.getByRole('checkbox', { name: '全选', exact: true });
  await expect.poll(() => all.isEnabled()).toBe(true);
  await all.click();
  await expect
    .poll(() => fixture.puts[2])
    .toEqual({ app: 'notion', body: { scope: 'all', enabled: false } });
  await expect.poll(() => all.isEnabled()).toBe(true);
  await all.click();
  await expect
    .poll(() => fixture.puts[3])
    .toEqual({ app: 'notion', body: { scope: 'all', enabled: true } });
  await expect.poll(() => all.isEnabled()).toBe(true);

  await disconnect('Notion');
  await card('飞书')
    .getByRole('button', { name: '已连接', exact: true })
    .click();
  await disconnect('飞书');
  fixture.removeFeishuConfiguration();
  await card('飞书').getByRole('button', { name: '连接', exact: true }).click();
  const feishu = dialog('飞书');
  await feishu.getByRole('button', { name: '重新授权', exact: true }).click();
  await feishu.waitFor({ state: 'hidden' });
  await card('飞书').waitFor({ state: 'detached' });
  expect(await shelf.getByRole('article').count()).toBe(4);
  expect(
    await shelf
      .getByRole('heading', { name: '协作与文档 1', exact: true })
      .count(),
  ).toBe(1);
  await employees.click();
  expect(await employeeGroup.count()).toBe(0);
  await shelf
    .getByRole('tablist', { name: '员工列表' })
    .getByRole('tab', { name: /^小 A / })
    .click();
}
