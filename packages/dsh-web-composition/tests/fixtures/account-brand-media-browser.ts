import { POST as brandMediaAi } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/ai/route';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Locator, Page, Request, Route } from 'playwright-core';
import { expect } from 'vitest';
import {
  GET as readModules,
  POST as addModule,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/modules/route';
import { GET as readBrandMedia } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/route';
import { GET as readMaterials } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/materials/route';
import { GET as selectMaterial } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/materials/revisions/[revisionId]/selection/route';
import { GET as previewMaterial } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/materials/revisions/[revisionId]/preview/route';
import { GET as downloadMaterial } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/materials/revisions/[revisionId]/download/route';
import {
  GET as readInstance,
  PATCH as updateInstance,
} from '../../../../apps/web/app/api/v1/employee-instances/[id]/route';
import { GET as readEmployeeContent } from '../../../../apps/web/app/api/v1/employee-instances/[id]/content/route';
import { GET as readCatalog } from '../../../../apps/web/app/api/v1/employee-instances/[id]/modules/route';
import {
  GET as readWorkspace,
  POST as command,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/route';
import { GET as context } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/context/route';
import { GET as events } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/events/route';
import { POST as upload } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/files/route';
import { GET as fileInfo } from '../../../../apps/web/app/api/v1/workbench/files/[id]/route';
import { GET as readScenes } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/scene-skills/route';
import { GET as readSkills } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/skills/route';
import { POST as previewSkill } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/skills/preview/route';
import { POST as confirmSkill } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/skills/confirm/route';
import {
  GET as readVocationalSkills,
  POST as manageVocationalSkill,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/vocational-skills/route';
import {
  GET as readSubagentPlugin,
  POST as changeSubagentPlugin,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/subagent-plugin/route';
import { GET as preview } from '../../../../apps/web/app/api/v1/workbench/files/[id]/preview/route';
import { GET as download } from '../../../../apps/web/app/api/v1/workbench/files/[id]/download/route';
import { GET as readIndustryPacks } from '../../../../apps/web/app/api/v1/me/industry-packs/route';
import { PUT as updateIndustryPackEmployees } from '../../../../apps/web/app/api/v1/me/industry-packs/[packId]/employees/route';

// The account harness forwards these same-origin requests to the actual Web
// routes. A directly connected rc.2 Guest never receives the business request.
export async function serveAccountBrandMedia(
  url: URL,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
) {
  const panel =
    /^\/api\/v1\/d-entry\/panels\/([^/]+)\/(modules|materials(?:\/revisions\/([^/]+)\/(selection|preview|download))?|scene-skills|skills(?:\/(?:preview|confirm))?|vocational-skills|subagent-plugin|brand-media(?:\/workspace(?:\/(?:context|events|files|ai))?)?)$/.exec(
      url.pathname,
    );
  const employee =
    /^\/api\/v1\/employee-instances\/([^/]+)(?:\/(modules|content))?$/.exec(
      url.pathname,
    );
  const file =
    /^\/api\/v1\/workbench\/files\/([^/]+)(?:\/(preview|download))?$/.exec(
      url.pathname,
    );
  const industryPack =
    /^\/api\/v1\/me\/industry-packs(?:\/([^/]+)\/employees)?$/.exec(
      url.pathname,
    );
  if (!panel && !employee && !file && !industryPack) return false;

  const active = new AbortController();
  outgoing.once('close', () => active.abort());
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers))
    if (value)
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  const chunks: Buffer[] = [];
  if (
    incoming.method === 'POST' ||
    incoming.method === 'PATCH' ||
    incoming.method === 'PUT'
  )
    for await (const chunk of incoming) chunks.push(chunk);

  const request = new Request(url, {
    method: incoming.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
    signal: active.signal,
  });
  const dispatch = () => {
    if (industryPack) {
      if (industryPack[1]) {
        return updateIndustryPackEmployees(request, {
          params: Promise.resolve({
            packId: decodeURIComponent(industryPack[1]),
          }),
        });
      }
      return readIndustryPacks(request);
    }
    if (panel) {
      const route = {
        params: Promise.resolve({ panelEmployeeInstanceId: panel[1]! }),
      };
      if (panel[3]) {
        const read =
          panel[4] === 'preview'
            ? previewMaterial
            : panel[4] === 'download'
              ? downloadMaterial
              : selectMaterial;
        return read(request, {
          params: Promise.resolve({
            panelEmployeeInstanceId: panel[1]!,
            revisionId: panel[3],
          }),
        });
      }
      switch (panel[2]) {
        case 'materials':
          return readMaterials(request, route);
        case 'modules':
          return (incoming.method === 'POST' ? addModule : readModules)(
            request,
            route,
          );
        case 'scene-skills':
          return readScenes(request, route);
        case 'skills':
          return readSkills(request, route);
        case 'skills/preview':
          return previewSkill(request, route);
        case 'skills/confirm':
          return confirmSkill(request, route);
        case 'vocational-skills':
          return (
            incoming.method === 'POST'
              ? manageVocationalSkill
              : readVocationalSkills
          )(request, route);
        case 'subagent-plugin':
          return (
            incoming.method === 'POST'
              ? changeSubagentPlugin
              : readSubagentPlugin
          )(request, route);
        case 'brand-media':
          return readBrandMedia(request, route);
        case 'brand-media/workspace/context':
          return context(request, route);
        case 'brand-media/workspace/events':
          return events(request, route);
        case 'brand-media/workspace/ai':
          return brandMediaAi(request, route);
        case 'brand-media/workspace/files':
          return upload(request, route);
        default:
          return (incoming.method === 'POST' ? command : readWorkspace)(
            request,
            route,
          );
      }
    }
    const route = { params: Promise.resolve({ id: (employee ?? file)![1]! }) };
    if (employee) {
      if (employee[2] === 'content') return readEmployeeContent(request, route);
      if (employee[2] === 'modules') return readCatalog(request, route);
      return (request.method === 'PATCH' ? updateInstance : readInstance)(
        request,
        route,
      );
    }
    switch (file![2]) {
      case 'preview':
        return preview(request, route);
      case 'download':
        return download(request, route);
      default:
        return fileInfo(request, route);
    }
  };
  const response = await dispatch();
  if (active.signal.aborted) {
    await response.body?.cancel();
    return true;
  }
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) outgoing.end();
  else {
    try {
      await pipeline(
        Readable.fromWeb(
          response.body as Parameters<typeof Readable.fromWeb>[0],
        ),
        outgoing,
        { signal: active.signal },
      );
    } catch (error) {
      if (!active.signal.aborted) throw error;
    }
  }
  return true;
}

type CaptureAccountBrandMedia = (
  state:
    | 'empty'
    | 'installed'
    | 'plugins-enabled'
    | 'workspace'
    | 'topics-empty'
    | 'topic-form'
    | 'references-ai'
    | 'topics-ai-running'
    | 'topics-ai-complete'
    | 'article-ai-running'
    | 'article-ai-complete'
    | 'images-ai-running'
    | 'images-ai-complete'
    | 'calendar-ai'
    | 'vocational'
    | 'topbar'
    | 'general-skill-detail'
    | 'team-task-detail'
    | 'brand-media-detail'
    | 'brand-media-before-open'
    | 'h3-waiting-shell'
    | 'employee-controls'
    | 'brand-topic'
    | 'brand-topic-details',
) => Promise<void>;

export async function expectPluginCardLayout(
  shelf: Locator,
  labels: readonly [PluginCardAction, PluginCardAction],
) {
  // Compare resting controls after the previous click leaves the pointer over
  // the newly rendered action.
  await shelf.page().mouse.move(0, 0);
  const titles = ['品牌自媒体', '团队协作', '子智能体'] as const;
  const controls = titles.map((title, index) => {
    const card = shelf.getByRole('article', { name: title, exact: true });
    const action = title === '团队协作' ? null : labels[index === 0 ? 0 : 1]!;
    return {
      title,
      card,
      action,
      button: action && card.getByRole('button', { name: action, exact: true }),
    };
  });
  await Promise.all(
    controls.map(({ card, button }) =>
      button
        ? button.waitFor()
        : card.getByText('已内置', { exact: true }).waitFor(),
    ),
  );
  // The current employee can use the plugin before the other catalogs finish.
  // Measure the resting geometry after their loading rows have cleared.
  await expect
    .poll(() =>
      shelf
        .getByRole('status')
        .filter({
          hasText: /^正在读取(?:启用|安装)状态…$/u,
        })
        .count(),
    )
    .toBe(0);
  const cards = await Promise.all(
    controls.map(async ({ title, card, action, button }) => {
      const details = card.getByRole('button', {
        name: `查看${title}详情`,
        exact: true,
      });
      const bounds = await card.boundingBox();
      const description = await card.locator(':scope > p').boundingBox();
      const detailsBounds = await details.boundingBox();
      if (!bounds || !description || !detailsBounds)
        throw Error('Plugin card is missing its visible content');
      expect(description.height).toBeGreaterThan(0);
      expect(description.x).toBeGreaterThan(bounds.x);
      expect(description.x + description.width).toBeLessThan(
        bounds.x + bounds.width,
      );
      if (button && action) {
        const measured = await button.evaluate((node, variant) => {
          const style = getComputedStyle(node, '::before');
          const box = node.getBoundingClientRect();
          const probe = document.createElement('span');
          probe.hidden = true;
          node.append(probe);
          const color = (value: string) => {
            probe.style.color = value;
            return getComputedStyle(probe).color;
          };
          const edge =
            variant === 'outline'
              ? 'var(--dsw-alias-border-l3)'
              : 'var(--dsw-alias-border-l2)';
          const fillsMatch =
            style.backgroundColor === color('var(--dsw-alias-bg-layer-1)');
          const edgesMatch = style.borderTopColor === color(edge);
          probe.remove();
          return {
            variant: node.getAttribute('data-variant'),
            center: box.y + box.height / 2,
            height: style.height,
            border: style.borderTopWidth,
            borderStyle: style.borderTopStyle,
            fillsMatch,
            edgesMatch,
          };
        }, pluginCardVariants[action]);
        expect(measured).toMatchObject({
          variant: pluginCardVariants[action],
          height: '32px',
          border: '1px',
          borderStyle: 'solid',
          fillsMatch: true,
          edgesMatch: true,
        });
        expect(measured.center).toBeGreaterThan(description.y);
      } else {
        expect(await card.getByRole('button').count()).toBe(1);
      }
      expect(detailsBounds.x).toBeCloseTo(bounds.x + 1, 0);
      expect(detailsBounds.y).toBeCloseTo(bounds.y + 1, 0);
      expect(detailsBounds.width).toBeCloseTo(bounds.width - 2, 0);
      expect(detailsBounds.height).toBeCloseTo(bounds.height - 2, 0);
      return {
        ...bounds,
        group: await card.evaluate((node) =>
          node.closest('section')?.getAttribute('aria-label'),
        ),
      };
    }),
  );
  const narrow = shelf.page().viewportSize()!.width <= 390;
  for (let index = 1; index < cards.length; index++) {
    const previous = cards[index - 1]!;
    const current = cards[index]!;
    expect(current.width).toBeCloseTo(previous.width, 0);
    if (narrow || current.group !== previous.group) {
      expect(current.x).toBeCloseTo(previous.x, 0);
      expect(current.y).toBeGreaterThanOrEqual(previous.y + previous.height);
    } else {
      expect(current.y).toBeCloseTo(previous.y, 0);
      expect(current.x).toBeGreaterThanOrEqual(previous.x + previous.width);
    }
  }
  expect(
    await shelf.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
}

const pluginCardVariants = {
  安装: 'outline',
  已安装: 'installed',
} as const;
type PluginCardAction = keyof typeof pluginCardVariants;

/** Start at the native click, then sample frames that Chromium can paint. */
export async function measureAccountBrandMediaOpen(
  page: Page,
  trigger: Locator,
  roots: {
    from: { threadId: string; nativeSessionId: string };
    to: { threadId: string; nativeSessionId: string };
  },
) {
  type Sample = {
    shellMs: number;
    usableMs: number;
    painted: { threadId: string; nativeSessionId: string };
  };
  await trigger.evaluate((button, { from, to }) => {
    const host = window as typeof window & {
      brandMediaOpenSample?: Promise<Sample>;
    };
    host.brandMediaOpenSample = new Promise<Sample>((resolve, reject) => {
      button.addEventListener(
        'click',
        () => {
          const start = performance.now();
          let shellMs: number | undefined;
          const visible = (selector: string) =>
            [...document.querySelectorAll<HTMLElement>(selector)].find(
              (node) => {
                const rect = node.getBoundingClientRect();
                return (
                  rect.width > 0 &&
                  rect.height > 0 &&
                  getComputedStyle(node).visibility === 'visible'
                );
              },
            );
          const ready = '[data-employee-brand-media-ready] [role="tabpanel"]';
          const current = ({ threadId, nativeSessionId }: typeof to) => {
            const selection = window.__a6Observed?.inspect() as
              { account?: string } | undefined;
            const port = window.__ALLRICE_ACCOUNT_WORKBENCH__;
            const root = port
              ?.getDirectory()
              ?.roots.find(({ target }) => target.threadId === threadId);
            return selection?.account === threadId &&
              root?.target.nativeSessionId === nativeSessionId &&
              !root.signal.aborted &&
              port?.isHostSelectionCurrent?.(root.target) === true
              ? root.target
              : undefined;
          };
          if (!current(from) || visible(ready))
            return reject(
              Error('BrandMedia timing started from the wrong view'),
            );
          const frame = () => {
            const elapsed = performance.now() - start;
            if (
              visible(
                '[data-employee-brand-media-opening], [data-employee-brand-media]',
              )
            )
              shellMs ??= elapsed;
            const readyPanel = visible(ready);
            const paintedThread = readyPanel?.closest<HTMLElement>(
              '[data-employee-brand-media-ready]',
            )?.dataset.employeeBrandMediaThread;
            if (readyPanel && paintedThread !== to.threadId)
              return reject(Error('BrandMedia painted the wrong conversation'));
            const root = current(to);
            if (readyPanel && !root)
              return reject(
                Error('BrandMedia became usable before the Host confirmed it'),
              );
            if (
              shellMs !== undefined &&
              paintedThread &&
              root?.threadId === paintedThread
            )
              return resolve({
                shellMs,
                usableMs: elapsed,
                painted: {
                  threadId: paintedThread,
                  nativeSessionId: root.nativeSessionId,
                },
              });
            if (elapsed > 5_000)
              return reject(Error('BrandMedia did not become usable'));
            requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        },
        { capture: true, once: true },
      );
    });
    void host.brandMediaOpenSample.catch(() => {});
  }, roots);
  await trigger.click();
  return page.evaluate(
    () =>
      (
        window as typeof window & {
          brandMediaOpenSample: Promise<Sample>;
        }
      ).brandMediaOpenSample,
  );
}

export async function exerciseAccountBrandMedia({
  page,
  editor,
  instanceId,
  loginSessionId,
  title,
  enterprise,
  capture,
  openFromCatalog,
  revoke,
  promptCount,
  verifyTopic,
  finishAi,
}: {
  page: Page;
  editor: Locator;
  instanceId: string;
  loginSessionId: string;
  title: string;
  enterprise: {
    fileName: string;
    text: string;
    pin: { origin: 'reference'; sourceId: string; revisionId: string };
  };
  capture: CaptureAccountBrandMedia;
  openFromCatalog: (capture: CaptureAccountBrandMedia) => Promise<void>;
  revoke: () => Promise<void>;
  promptCount: () => number;
  verifyTopic: () => Promise<void>;
  finishAi: (id: string) => Promise<void>;
}) {
  const navigation = page.getByRole('button', {
    name: '职业技能',
    exact: true,
  });
  const shelf = page.getByRole('region', { name: '职业技能' });
  const applications = shelf.getByRole('tab', {
    name: '应用插件 3',
    exact: true,
  });
  const card = shelf.getByRole('article', {
    name: '品牌自媒体',
    exact: true,
  });
  const teamCard = shelf.getByRole('article', {
    name: '团队协作',
    exact: true,
  });
  const pluginDetails = page.getByRole('dialog', {
    name: '品牌自媒体',
    exact: true,
  });
  const detailTrigger = card.getByRole('button', {
    name: '查看品牌自媒体详情',
    exact: true,
  });
  const launch = pluginDetails.getByRole('button', {
    name: '打开面板',
    exact: true,
  });
  const back = shelf.getByRole('button', { name: '返回聊天', exact: true });
  const workspace = page.locator('[data-employee-brand-media]');
  const openShelf = async () => {
    await navigation.click();
    await applications.click();
  };
  await editor.fill('保留这份尚未发送的账号草稿。');
  const before = await editor.innerHTML();
  expect(
    await page.getByRole('button', { name: /^能力(?:$|[： ])/u }).count(),
  ).toBe(0);
  await capture('topbar');
  await openShelf();
  // The planner's earlier binding was revoked. The account still has the
  // plugin, and the analyst still needs a first employee binding.
  await expectPluginCardLayout(shelf, ['已安装', '已安装']);
  const brandMetadata = card.getByText(/^AllRice 官方 · \d/u);
  await brandMetadata.waitFor();
  await capture('empty');
  await teamCard
    .getByRole('button', { name: '查看团队协作详情', exact: true })
    .click();
  const teamDetails = page.getByRole('dialog', {
    name: '团队协作',
    exact: true,
  });
  await teamDetails.getByText('内置对话能力', { exact: true }).waitFor();
  await capture('team-task-detail');
  await teamDetails.getByRole('button', { name: '关闭', exact: true }).click();
  const installed = page.waitForResponse(
    (reply) =>
      reply.request().method() === 'POST' &&
      new URL(reply.url()).pathname ===
        '/api/v1/d-entry/panels/' + instanceId + '/modules',
  );
  await card.getByRole('button', { name: '已安装', exact: true }).click();
  const pinBrand = page.getByRole('dialog', {
    name: '品牌自媒体',
    exact: true,
  });
  const analyst = pinBrand.getByRole('switch', {
    name: '数据分析',
    exact: true,
  });
  expect(await analyst.getAttribute('aria-checked')).toBe('false');
  await analyst.click();
  await pinBrand.getByRole('button', { name: '保存', exact: true }).click();
  const installedReply = await installed;
  expect(installedReply.status(), await installedReply.text()).toBe(200);
  await launch.waitFor();
  await pluginDetails
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await expectPluginCardLayout(shelf, ['已安装', '已安装']);
  await capture('installed');

  await shelf.getByRole('tab', { name: /^员工启停 /u }).click();
  const analystTab = shelf
    .getByRole('tablist', { name: '员工列表' })
    .getByRole('tab', { name: /^数据分析 /u });
  expect(await analystTab.getAttribute('aria-selected')).toBe('true');
  const employeeSwitch = shelf
    .getByRole('region', { name: '数据分析', exact: true })
    .getByRole('switch', {
      name: '数据分析 · 品牌自媒体',
      exact: true,
    });
  await expect
    .poll(() => employeeSwitch.getAttribute('aria-checked'))
    .toBe('true');
  await employeeSwitch.click();
  await expect
    .poll(() => employeeSwitch.getAttribute('aria-checked'))
    .toBe('false');
  await applications.click();
  await card.getByRole('button', { name: '已安装', exact: true }).waitFor();
  await brandMetadata.waitFor();
  await detailTrigger.click();
  expect(await launch.count()).toBe(0);
  const details = pluginDetails;
  const detailsSwitch = details.getByRole('switch', {
    name: '数据分析',
    exact: true,
  });
  await detailsSwitch.click();
  await expect
    .poll(() => detailsSwitch.getAttribute('aria-checked'))
    .toBe('true');
  await capture('brand-media-detail');
  await details.getByRole('button', { name: '关闭', exact: true }).click();
  await back.click();
  await shelf.waitFor({ state: 'hidden' });
  const enabledDraft = await editor.innerHTML();
  expect(enabledDraft).toBe(before);
  // The bounded first page cannot replace the full month. Until the
  // latter arrives, the shelf remains mounted and can receive restored focus.
  const resume = Promise.withResolvers<void>();
  const workspaceUrl = `/api/v1/d-entry/panels/${instanceId}/brand-media/workspace`;
  const bootstrap = (url: URL) =>
    url.pathname === workspaceUrl &&
    url.searchParams.get('operation') === 'bootstrap';
  const calendar = (url: URL) =>
    url.pathname === workspaceUrl &&
    url.searchParams.get('view') === 'calendar';
  const partial = async (route: Route) => {
    const response = await route.fetch();
    const result = await response.json();
    await route.fulfill({
      response,
      json: {
        ...result,
        calendar: { ...result.calendar, complete: false },
      },
    });
  };
  const hold = async (route: Route) => {
    await resume.promise;
    await route.fallback().catch(() => {});
  };
  await openShelf();
  await page.route(bootstrap, partial, { times: 1 });
  await page.route(calendar, hold);
  const requested = page.waitForRequest(
    (request) => request.method() === 'GET' && calendar(new URL(request.url())),
  );
  let modelRequests = 0;
  const recordModelRequest = (request: Request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/d-entry/account/rpc' &&
      request.postDataJSON().endpoint === 'models/catalog'
    )
      modelRequests++;
  };
  void requested.catch(() => {});
  const shell = page.locator(
    '[data-allrice-plugin-pending] [data-employee-brand-media-opening]',
  );
  const catalog = page.locator('[data-allrice-vocational-catalog]');
  const retryNotice = page.getByText('暂时无法打开品牌自媒体，请重试。', {
    exact: true,
  });
  try {
    await detailTrigger.click();
    await capture('brand-media-before-open');
    await launch.click();
    await requested;
    await pluginDetails.waitFor({ state: 'hidden' });
    await shell.waitFor();
    expect(
      await shell.evaluate((node) => !!node.closest('[role="dialog"]')),
    ).toBe(false);
    await catalog.waitFor();
    const layer = shell.locator('xpath=..');
    const originalViewport = page.viewportSize()!;
    for (const width of [1440, 390]) {
      await page.setViewportSize({ ...originalViewport, width });
      await expect
        .poll(async () => {
          const bounds = await catalog.boundingBox();
          const frame = await layer.boundingBox();
          if (!bounds || !frame) return Infinity;
          return Math.max(
            Math.abs(frame.x - bounds.x),
            Math.abs(frame.y - bounds.y),
            Math.abs(frame.width - bounds.width),
            Math.abs(frame.y + frame.height - bounds.y - bounds.height),
          );
        })
        .toBeLessThanOrEqual(2);
    }
    await page.setViewportSize(originalViewport);
    expect(
      await catalog.evaluate((element) => {
        element.querySelector('button')?.focus({ preventScroll: true });
        return {
          inert: element.closest('[inert]') !== null,
          containsFocus: element.contains(document.activeElement),
        };
      }),
    ).toEqual({ inert: true, containsFocus: false });
    await capture('h3-waiting-shell');
    page.on('request', recordModelRequest);
    const readModels = page.evaluate(() =>
      window.__a6Observed!.readModelCatalog(),
    );
    void readModels.catch(() => {});
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(modelRequests).toBe(0);
    await shell.getByRole('button', { name: '返回聊天' }).click();
    await shell.waitFor({ state: 'hidden' });
    await expect(readModels).resolves.toBe(true);
    // The native composer can resume its own queued catalog reads too.
    expect(modelRequests).toBeGreaterThan(0);
    await expect
      .poll(() =>
        detailTrigger.evaluate((node) => node === document.activeElement),
      )
      .toBe(true);
    expect(
      await shelf
        .getByText('暂时无法打开品牌自媒体，请核对当前员工的权限。', {
          exact: true,
        })
        .count(),
    ).toBe(0);
    expect(await workspace.count()).toBe(0);
    expect(await retryNotice.count()).toBe(0);
  } finally {
    page.off('request', recordModelRequest);
    resume.resolve();
    await page.unroute(calendar, hold);
    await page.unroute(bootstrap, partial);
  }
  const priorLocation = page.url();
  const launchRequested = Promise.withResolvers<ReturnType<Route['request']>>();
  const releaseLaunch = Promise.withResolvers<void>();
  const launchSettled = Promise.withResolvers<void>();
  const holdLaunch = async (route: Route) => {
    launchRequested.resolve(route.request());
    try {
      await releaseLaunch.promise;
      // This gate is before Host selection. Escape cancels this request;
      // the accepted-then-late-reply cases exercise the other boundary.
      await route.abort().catch(() => {});
    } finally {
      launchSettled.resolve();
    }
  };
  await page.route(bootstrap, holdLaunch);
  try {
    await detailTrigger.click();
    await launch.click();
    const request = await launchRequested.promise;
    const cancelled = page.waitForEvent('requestfailed', {
      predicate: (failed) => failed === request,
      timeout: 7000,
    });
    void cancelled.catch(() => {});
    await pluginDetails.waitFor({ state: 'hidden' });
    await shell.getByRole('button', { name: '返回聊天' }).press('Escape');
    await shell.waitFor({ state: 'hidden' });
    expect((await cancelled).failure()?.errorText).toBe('net::ERR_ABORTED');
    expect(await workspace.count()).toBe(0);
    expect(await retryNotice.count()).toBe(0);
    await expect
      .poll(() =>
        detailTrigger.evaluate((node) => node === document.activeElement),
      )
      .toBe(true);
    releaseLaunch.resolve();
    await launchSettled.promise;
    expect(await request.response()).toBeNull();
    expect(page.url()).toBe(priorLocation);
    expect(await workspace.count()).toBe(0);
    expect(await retryNotice.count()).toBe(0);
  } finally {
    releaseLaunch.resolve();
    await page.unroute(bootstrap, holdLaunch);
  }
  await back.click();
  expect(await editor.innerHTML()).toBe(before);
  await openShelf();
  await page.route(bootstrap, (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });
  await detailTrigger.click();
  await launch.click();
  await pluginDetails.waitFor({ state: 'hidden' });
  await retryNotice.waitFor();
  expect(await workspace.count()).toBe(0);
  await expect
    .poll(() =>
      detailTrigger.evaluate((node) => node === document.activeElement),
    )
    .toBe(true);
  await back.click();
  expect(await editor.innerHTML()).toBe(before);
  await openFromCatalog(capture);
  const topicsTab = workspace.getByRole('tab', { name: '选题库' });
  const ai = workspace.getByRole('button', {
    name: 'AI 生成选题',
    exact: true,
  });
  const addTopic = workspace.getByRole('button', {
    name: '新建选题',
    exact: true,
  });
  const workspacePath = `/api/v1/d-entry/panels/${instanceId}/brand-media/workspace`;
  const topicsRead = (url: URL) =>
    url.pathname === workspacePath && url.searchParams.get('view') === 'topics';
  let topicReads = 0;
  const countTopics = (request: Request) => {
    if (request.method() === 'GET' && topicsRead(new URL(request.url())))
      topicReads++;
  };
  const started = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(started);
  page.on('request', countTopics);
  await topicsTab.click();
  await workspace.getByText('还没有选题', { exact: true }).waitFor();
  expect(topicReads).toBe(1);
  expect(await workspace.getByText(/4\.0 会话接入/).count()).toBe(0);
  expect(await ai.count()).toBe(1);
  expect(await addTopic.count()).toBe(1);
  await capture('topics-empty');
  await workspace.getByRole('button', { name: '返回聊天' }).click();
  await workspace.waitFor({ state: 'hidden' });

  async function reopenTopics() {
    await openShelf();
    await detailTrigger.click();
    await launch.click();
    await topicsTab.click();
  }
  const threadUrl = page.url();
  const sent = promptCount();
  await page.clock.setFixedTime(started + 14_999);
  await reopenTopics();
  await workspace.getByText('还没有选题', { exact: true }).waitFor();
  expect(topicReads).toBe(1);
  await workspace.getByRole('button', { name: '返回聊天' }).click();
  await workspace.waitFor({ state: 'hidden' });
  await page.clock.setFixedTime(started + 15_001);
  const blockedList = {
    status: 409,
    json: {
      error: {
        code: 'CONFLICT',
        message: '选题的参考资料已撤回。',
        requestId: crypto.randomUUID(),
        retryable: false,
      },
    },
  };
  await page.route(topicsRead, (route) => route.fulfill(blockedList), {
    times: 1,
  });
  await reopenTopics();
  await workspace
    .getByText('选题的参考资料已撤回。', { exact: true })
    .waitFor();
  expect(topicReads).toBe(2);
  expect(await ai.isEnabled()).toBe(true);
  expect(await addTopic.isEnabled()).toBe(true);
  await workspace.getByRole('button', { name: '重试', exact: true }).click();
  await workspace.getByText('还没有选题', { exact: true }).waitFor();
  expect(topicReads).toBe(3);
  page.off('request', countTopics);
  await page.clock.setSystemTime(Date.now());
  await addTopic.last().click();
  const form = page.getByRole('dialog', { name: '新建选题', exact: true });
  const saveTopic = form.getByRole('button', { name: '保存选题', exact: true });
  expect(await saveTopic.isEnabled()).toBe(false);
  await form.getByRole('textbox', { name: '选题标题' }).fill(title);
  await form
    .getByRole('textbox', { name: '核心摘要 / 角度' })
    .fill('按用户实际场景明确三个选题角度。');
  await form
    .getByRole('combobox', { name: '目标栏目' })
    .selectOption('xiaohongshu');
  await capture('topic-form');
  await page.route(topicsRead, (route) => route.fulfill(blockedList), {
    times: 1,
  });
  const added = page.waitForResponse((reply) => {
    const request = reply.request();
    return (
      request.method() === 'POST' &&
      new URL(reply.url()).pathname === workspacePath &&
      request.postDataJSON()?.operation === 'topic.add'
    );
  });
  await saveTopic.click();
  const response = await added;
  expect(response.status(), await response.text()).toBe(200);
  expect(await response.json()).toMatchObject({
    replayed: false,
    result: {
      kind: 'topic',
      topic: {
        candidate: { title },
        sourceRunId: null,
        publicationPlatform: 'xiaohongshu',
      },
    },
  });
  await verifyTopic();
  await form.waitFor({ state: 'hidden' });
  await workspace.getByText(title, { exact: true }).waitFor();
  const topic = workspace.getByRole('button', {
    name: '创建稿件',
    exact: true,
  });
  await workspace
    .getByText('选题的参考资料已撤回。', { exact: true })
    .waitFor();
  await expect
    .poll(() => topic.evaluate((el) => el === document.activeElement))
    .toBe(true);
  // The row saved on page one stays out of a failed page two.
  await page.route(
    topicsRead,
    async (route) => {
      const reply = await route.fetch();
      const result = await reply.json();
      const { createdAt, id } = result.items[0];
      await route.fulfill({
        json: { ...result, nextCursor: { createdAt, id } },
      });
    },
    { times: 1 },
  );
  await workspace.getByRole('button', { name: '重试', exact: true }).click();
  const laterTopics = (url: URL) =>
    topicsRead(url) && url.searchParams.has('cursor');
  await page.route(laterTopics, (route) => route.fulfill(blockedList), {
    times: 1,
  });
  await workspace.getByRole('button', { name: '下一页', exact: true }).click();
  await workspace
    .getByText('选题的参考资料已撤回。', { exact: true })
    .waitFor();
  expect(await topic.count()).toBe(0);
  await workspace
    .getByRole('button', { name: '返回第一页', exact: true })
    .click();
  await workspace.getByText(title, { exact: true }).waitFor();
  await topic.click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '创建稿件', exact: true })
    .click();
  await workspace.getByRole('heading', { name: title, exact: true }).waitFor();
  const materialQuery = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === `/api/v1/d-entry/panels/${instanceId}/materials`;
  });
  void materialQuery.catch(() => {});
  await workspace.getByRole('button', { name: '添加参考资料' }).click();
  const materials = page.getByRole('dialog', { name: '添加参考资料' });
  await materials.getByRole('checkbox', { name: enterprise.fileName }).check();
  expect((await materialQuery).headers()['x-allrice-expected-session-id']).toBe(
    loginSessionId,
  );
  await materials.getByRole('button', { name: '添加', exact: true }).click();
  await materials.waitFor({ state: 'hidden' });
  await workspace.getByText(enterprise.fileName, { exact: true }).waitFor();
  for (const action of ['preview', 'download'] as const) {
    const path = `/api/v1/d-entry/panels/${instanceId}/materials/revisions/${enterprise.pin.revisionId}/`;
    const receipt = page.waitForResponse(
      (reply) => new URL(reply.url()).pathname === path + action,
    );
    const selection = page.waitForResponse(
      (reply) => new URL(reply.url()).pathname === path + 'selection',
    );
    void receipt.catch(() => {});
    void selection.catch(() => {});
    const download =
      action === 'download' ? page.waitForEvent('download') : undefined;
    void download?.catch(() => {});
    await workspace
      .getByRole('button', {
        name: (action === 'preview' ? '预览 ' : '下载 ') + enterprise.fileName,
        exact: true,
      })
      .click();
    const response = await receipt;
    const named = await selection;
    expect(named.status()).toBe(200);
    expect(named.request().headers()['x-allrice-expected-session-id']).toBe(
      loginSessionId,
    );
    expect(response.status()).toBe(200);
    expect(response.request().headers()['x-allrice-expected-session-id']).toBe(
      loginSessionId,
    );
    if (download) {
      const artifact = await download;
      expect(artifact.suggestedFilename()).toBe(enterprise.fileName);
      const downloaded = await artifact.path();
      if (!downloaded) throw Error('Missing enterprise download');
      expect(await readFile(downloaded, 'utf8')).toBe(enterprise.text);
    } else {
      const preview = page.getByRole('dialog', {
        name: '稿件预览',
        exact: true,
      });
      await preview.getByText(enterprise.text, { exact: true }).waitFor();
      await preview
        .getByRole('button', { name: '关闭稿件预览', exact: true })
        .click();
      await preview.waitFor({ state: 'hidden' });
    }
  }
  const name = '品牌账号工作台验收.txt';
  const bytes = Buffer.from('账号主区通过授权接口下载这份原件。');
  await workspace.getByRole('button', { name: '添加参考资料' }).click();
  await page.getByRole('tab', { name: '上传文件' }).click();
  const dialog = page.getByRole('dialog');
  await dialog
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: 'text/plain', buffer: bytes });
  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await workspace.getByRole('button', { name: '预览 ' + name }).click();
  await page
    .getByRole('dialog', { name: '稿件预览' })
    .getByText(bytes.toString())
    .waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const received = page.waitForEvent('download');
  await workspace.getByRole('button', { name: '下载 ' + name }).click();
  const file = await received;
  expect(file.suggestedFilename()).toBe(name);
  expect(await readFile((await file.path())!)).toEqual(bytes);
  await capture('workspace');
  await workspace.getByRole('button', { name: '排期', exact: true }).click();
  const planned = new Date(Date.now() + 7 * 86400000)
    .toISOString()
    .slice(0, 16);
  await page.getByLabel('发布时间').fill(planned);
  await dialog.getByRole('button', { name: '保存排期' }).click();
  await workspace.getByText('排期已保存。', { exact: true }).waitFor();
  await dialog.waitFor({ state: 'hidden' });
  // The public main slot handles Escape when it owns keyboard focus.
  await workspace.getByRole('button', { name: '返回聊天' }).focus();
  await page.keyboard.press('Escape');
  await workspace.waitFor({ state: 'hidden' });
  expect(await editor.innerHTML()).toBe(before);

  await reopenTopics();
  const aiPath = workspacePath + '/ai';
  async function startAi(click: () => Promise<void>, operation: string) {
    const admitted = page.waitForResponse((response) => {
      const sent = response.request();
      return (
        new URL(response.url()).pathname === aiPath &&
        sent.method() === 'POST' &&
        sent.postDataJSON()?.input?.operation === operation
      );
    });
    await click();
    const reply = await admitted;
    expect(reply.status(), await reply.text()).toBe(200);
    expect(await workspace.isVisible()).toBe(true);
    expect(page.url()).toBe(threadUrl);
    expect(promptCount()).toBe(sent);
    await workspace.getByText(/生成中…$/u).waitFor();
    return {
      run: (await reply.json()) as { id: string; input: unknown },
      request: reply.request(),
    };
  }
  async function startDialog(
    trigger: Locator,
    fill?: { label: string; value: string },
  ) {
    await trigger.click();
    const dialog = page.getByRole('dialog');
    if (fill) await dialog.getByLabel(fill.label).fill(fill.value);
    await dialog.getByRole('button', { name: '开始生成', exact: true }).click();
  }
  const topics = await startAi(async () => {
    await ai.click();
    const picker = page.getByRole('dialog', { name: 'AI 生成选题' });
    await picker.getByRole('button', { name: '添加参考资料' }).click();
    await picker.getByRole('checkbox', { name: enterprise.fileName }).check();
    await capture('references-ai');
    await picker.getByRole('tab', { name: '上传文件' }).click();
    await picker.locator('input[type="file"]').setInputFiles({
      name: '活动内部补充.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('本次门店活动的暗号是山茶拿铁。'),
    });
    await picker.getByRole('button', { name: '开始生成' }).click();
  }, 'topics');
  expect(topics.run.input).toMatchObject({
    references: [
      enterprise.pin,
      { origin: 'upload', file: { objectId: expect.any(String) } },
    ],
  });
  await capture('topics-ai-running');
  await workspace.getByRole('button', { name: '返回聊天' }).click();
  await editor.waitFor();
  expect(await editor.innerHTML()).toBe(before);
  await finishAi(topics.run.id);
  await reopenTopics();
  await workspace.getByText('冬季门店里的暖意', { exact: true }).waitFor();
  await workspace
    .getByText('AI 生成选题 · 已加入选题库', { exact: true })
    .waitFor();
  await capture('topics-ai-complete');

  const draft = await startAi(
    () =>
      startDialog(
        workspace
          .getByRole('article', { name: '冬季门店里的暖意' })
          .getByRole('button', { name: 'AI 撰稿', exact: true }),
      ),
    'draft',
  );
  await finishAi(draft.run.id);
  await workspace
    .getByRole('button', { name: '查看稿件', exact: true })
    .click();
  await workspace
    .getByRole('heading', { name: '这一年，谢谢你常来', exact: true })
    .waitFor();
  await workspace.getByText(/天一冷，店里就会换上一盏暖光/u).waitFor();
  await workspace.getByText(enterprise.fileName, { exact: true }).waitFor();
  await workspace.getByText('活动内部补充.txt', { exact: true }).waitFor();
  const rewrite = await startAi(async () => {
    await workspace
      .getByLabel('改稿要求', { exact: true })
      .fill('把开头写短一点。');
    await workspace
      .getByRole('button', { name: 'AI 改稿', exact: true })
      .click();
  }, 'rewrite');
  await capture('article-ai-running');
  await finishAi(rewrite.run.id);
  await workspace
    .getByText('AI 改稿 · 新版本已回填', { exact: true })
    .waitFor();
  await workspace.getByText(/天冷了，店里见。/u).waitFor();
  await capture('article-ai-complete');
  await page.setViewportSize({ width: 1280, height: 640 });
  const rewriteAction = workspace.getByRole('button', {
    name: 'AI 改稿',
    exact: true,
  });
  await rewriteAction.scrollIntoViewIfNeeded();
  expect(
    await rewriteAction.evaluate((button) => {
      const { top, bottom } = button.getBoundingClientRect();
      return top >= 0 && bottom <= window.innerHeight;
    }),
  ).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    1280,
  );
  await page.setViewportSize({ width: 1440, height: 900 });

  const image = await startAi(
    () =>
      startDialog(
        workspace.getByRole('button', { name: '加配图', exact: true }),
        {
          label: '画面描述',
          value: '冬日傍晚，暖光照进门店。',
        },
      ),
    'image',
  );
  await capture('images-ai-running');
  await finishAi(image.run.id);
  await workspace.getByRole('img', { name: '封面图' }).waitFor();
  await capture('images-ai-complete');

  const conflict = await startAi(async () => {
    await workspace.getByLabel('改稿要求', { exact: true }).fill('保留冲突稿');
    await workspace
      .getByRole('button', { name: 'AI 改稿', exact: true })
      .click();
  }, 'rewrite');
  await workspace.getByRole('button', { name: '排期', exact: true }).click();
  const schedule = page.getByRole('dialog', { name: '修改排期' });
  const scheduledAt = await page.evaluate(() => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setMinutes(tomorrow.getMinutes() - tomorrow.getTimezoneOffset());
    return tomorrow.toISOString().slice(0, 16);
  });
  await schedule.getByLabel('发布时间').fill(scheduledAt);
  await schedule.getByRole('button', { name: '保存排期' }).click();
  await schedule.waitFor({ state: 'hidden' });
  await finishAi(conflict.run.id);
  await workspace.getByText(/已有更新，未覆盖当前版本/u).waitFor();
  await workspace.getByText('查看保留的 AI 稿', { exact: true }).click();
  await workspace.getByText(/冬日活动已调整。/u).waitFor();
  await workspace.getByText(/天冷了，店里见。/u).waitFor();
  await workspace.getByRole('tab', { name: '排期表' }).click();
  const [year, month] = scheduledAt.split('-');
  const monthHeading = workspace.getByText(`${year} 年 ${Number(month)} 月`, {
    exact: true,
  });
  await workspace.getByRole('button', { name: '返回本月' }).waitFor();
  if (!(await monthHeading.isVisible()))
    await workspace.getByRole('button', { name: '下个月' }).click();
  await monthHeading.waitFor();
  await workspace.getByRole('button', { name: '这一年，谢谢你常来' }).waitFor();
  await capture('calendar-ai');

  await workspace.getByRole('tab', { name: '文章库' }).click();
  await workspace.getByRole('button', { name: title, exact: true }).click();
  await workspace.getByRole('button', { name: '排期', exact: true }).click();
  await page.getByRole('dialog', { name: '修改排期' }).waitFor();
  await revoke();
  const headers = await topics.request.allHeaders();
  const revoked = await page.request.post(topics.request.url(), {
    headers,
    data: {
      action: 'start',
      input: {
        ...(topics.run.input as object),
        requestId: crypto.randomUUID(),
      },
    },
  });
  expect([403, 409]).toContain(revoked.status());
  await workspace.waitFor({ state: 'hidden' });
  await page
    .getByRole('dialog', { name: '修改排期' })
    .waitFor({ state: 'hidden' });
  expect(await editor.innerHTML()).toBe(before);
  await openShelf();
  await card.getByRole('button', { name: '已安装', exact: true }).waitFor();
  await brandMetadata.waitFor();
  await detailTrigger.click();
  expect(await launch.count()).toBe(0);
  await expect
    .poll(() => detailsSwitch.getAttribute('aria-checked'))
    .toBe('false');
  await pluginDetails
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await back.click();
}
