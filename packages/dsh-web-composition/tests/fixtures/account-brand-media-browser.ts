import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Locator, Page } from 'playwright-core';
import { expect } from 'vitest';
import {
  GET as readModules,
  POST as addModule,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/modules/route';
import { GET as readBrandMedia } from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/route';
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
  GET as readTeamTaskPlugin,
  POST as changeTeamTaskPlugin,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/team-task-plugin/route';
import {
  GET as readSubagentPlugin,
  POST as changeSubagentPlugin,
} from '../../../../apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/subagent-plugin/route';
import { GET as preview } from '../../../../apps/web/app/api/v1/workbench/files/[id]/preview/route';
import { GET as download } from '../../../../apps/web/app/api/v1/workbench/files/[id]/download/route';

// The account harness forwards these same-origin requests to the actual Web
// routes. A directly connected rc.2 Guest never receives the business request.
export async function serveAccountBrandMedia(
  url: URL,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
) {
  const panel =
    /^\/api\/v1\/d-entry\/panels\/([^/]+)\/(modules|scene-skills|skills(?:\/(?:preview|confirm))?|vocational-skills|team-task-plugin|subagent-plugin|brand-media(?:\/workspace(?:\/(?:context|events|files))?)?)$/.exec(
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
  if (!panel && !employee && !file) return false;

  const active = new AbortController();
  outgoing.once('close', () => active.abort());
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers))
    if (value)
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  const chunks: Buffer[] = [];
  if (incoming.method === 'POST' || incoming.method === 'PATCH')
    for await (const chunk of incoming) chunks.push(chunk);

  const request = new Request(url, {
    method: incoming.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
    signal: active.signal,
  });
  const dispatch = () => {
    if (panel) {
      const route = {
        params: Promise.resolve({ panelEmployeeInstanceId: panel[1]! }),
      };
      switch (panel[2]) {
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
        case 'team-task-plugin':
          return (
            incoming.method === 'POST'
              ? changeTeamTaskPlugin
              : readTeamTaskPlugin
          )(request, route);
        case 'brand-media':
          return readBrandMedia(request, route);
        case 'brand-media/workspace/context':
          return context(request, route);
        case 'brand-media/workspace/events':
          return events(request, route);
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
    | 'topic-draft'
    | 'vocational'
    | 'topbar'
    | 'general-skill-detail'
    | 'team-task-detail'
    | 'brand-media-detail'
    | 'employee-controls'
    | 'brand-topic'
    | 'brand-topic-details',
) => Promise<void>;

export async function expectPluginCardLayout(
  shelf: Locator,
  labels: readonly [string, string, string],
) {
  // Compare resting controls after the previous click leaves the pointer over
  // the newly rendered action.
  await shelf.page().mouse.move(0, 0);
  const titles = ['品牌自媒体', '团队任务', '子智能体'] as const;
  const cards = await Promise.all(
    titles.map(async (title, index) => {
      const card = shelf.getByRole('article').filter({ hasText: title });
      await card.getByText('AllRice 官方', { exact: true }).waitFor();
      const button = card.getByRole('button', {
        name: labels[index],
        exact: true,
      });
      await button.waitFor();
      const description = await card.locator(':scope > p').boundingBox();
      expect(description).not.toBeNull();
      const measured = await button.evaluate((node) => {
        const style = getComputedStyle(node);
        const bounds = node.getBoundingClientRect();
        return {
          y: bounds.y,
          height: bounds.height,
          border: Number.parseFloat(style.borderTopWidth),
          borderStyle: style.borderTopStyle,
          borderColor: style.borderTopColor,
          color: style.color,
          background: style.backgroundColor,
        };
      });
      const { y, ...appearance } = measured;
      return { y, appearance, description: description!.height };
    }),
  );
  const [brand, team, subagent] = cards;
  expect(brand!.appearance).toMatchObject({
    height: 32,
    borderStyle: 'solid',
    background: 'rgba(0, 0, 0, 0)',
  });
  expect(brand!.appearance.border).toBeGreaterThan(0);
  expect(team).toEqual(brand);
  expect(subagent!.appearance).toEqual(brand!.appearance);
}

export async function exerciseAccountBrandMedia({
  page,
  observe,
  editor,
  instanceId,
  title,
  capture,
  openFromCatalog,
  revoke,
  promptCount,
  verifyTopic,
  cancelNavigation,
  openDetailsDialog,
}: {
  page: Page;
  observe: <T>(stage: string, observed: Promise<T>) => Promise<T>;
  editor: Locator;
  instanceId: string;
  title: string;
  capture: CaptureAccountBrandMedia;
  openFromCatalog: (capture: CaptureAccountBrandMedia) => Promise<void>;
  revoke: () => Promise<void>;
  promptCount: () => number;
  verifyTopic: () => Promise<void>;
  cancelNavigation: () => Promise<void>;
  openDetailsDialog: () => Promise<Locator>;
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
  const card = shelf.locator('article').filter({
    has: page.getByRole('button', { name: '品牌自媒体', exact: true }),
  });
  const teamCard = shelf.locator('article').filter({
    has: page.getByRole('button', { name: '团队任务', exact: true }),
  });
  const launch = card.getByRole('button', { name: '打开', exact: true });
  const back = shelf.getByRole('button', { name: '返回聊天', exact: true });
  const workspace = page.getByRole('main', { name: '品牌自媒体工作区' });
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
  await card.getByText('未安装', { exact: true }).waitFor();
  await teamCard.getByText('未安装', { exact: true }).waitFor();
  expect(await card.getByRole('button').allTextContents()).toEqual([
    '品牌自媒体',
    '安装',
  ]);
  expect(await teamCard.getByRole('button').allTextContents()).toEqual([
    '团队任务',
    '安装',
  ]);
  await expectPluginCardLayout(shelf, ['安装', '安装', '打开']);
  await capture('empty');
  await teamCard.getByRole('button', { name: '团队任务', exact: true }).click();
  const teamDetails = page.getByRole('dialog', {
    name: '团队任务',
    exact: true,
  });
  await teamDetails
    .getByText('应用插件 · AllRice 官方', { exact: true })
    .waitFor();
  await capture('team-task-detail');
  await teamDetails.getByRole('button', { name: '关闭', exact: true }).click();
  const installed = page.waitForResponse(
    (reply) =>
      reply.request().method() === 'POST' &&
      new URL(reply.url()).pathname ===
        '/api/v1/d-entry/panels/' + instanceId + '/modules',
  );
  await card.getByRole('button', { name: '安装', exact: true }).click();
  const installedReply = await installed;
  expect(installedReply.status(), await installedReply.text()).toBe(200);
  await launch.waitFor();
  await expectPluginCardLayout(shelf, ['打开', '安装', '打开']);
  await capture('installed');

  await shelf.getByRole('tab', { name: /^员工启停 /u }).click();
  expect(
    await shelf
      .getByRole('button', { name: '数据分析', exact: true })
      .getAttribute('aria-expanded'),
  ).toBe('true');
  const employeeSwitch = shelf.getByRole('switch', {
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
  await card.getByText('未启用', { exact: true }).waitFor();
  await card.getByRole('button', { name: '品牌自媒体', exact: true }).click();
  const details = page.getByRole('dialog', { name: '品牌自媒体', exact: true });
  await details
    .getByRole('button', { name: '为当前员工启用', exact: true })
    .click();
  await details.getByText('当前员工已启用', { exact: true }).waitFor();
  await capture('brand-media-detail');
  await details.getByRole('button', { name: '关闭', exact: true }).click();
  await back.click();
  await shelf.waitFor({ state: 'hidden' });
  const enabledDraft = await editor.innerHTML();
  expect(enabledDraft).toBe(before);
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
  await topicsTab.click();
  await workspace.getByText('还没有选题', { exact: true }).waitFor();
  expect(await workspace.getByText(/4\.0 会话接入/).count()).toBe(0);
  expect(await ai.count()).toBe(2);
  expect(await addTopic.count()).toBe(2);
  await capture('topics-empty');

  const workspacePath = `/api/v1/d-entry/panels/${instanceId}/brand-media/workspace`;
  async function reopenTopics() {
    await openShelf();
    await launch.click();
    await topicsTab.click();
  }
  const threadUrl = page.url();
  const sent = promptCount();
  // A revoked stream may deliver a buffered ready frame followed by EOF.
  const grantRoute = (url: URL) => url.pathname === workspacePath + '/events';
  const checking = Promise.withResolvers<void>();
  const releaseGrant = Promise.withResolvers<void>();
  await page.route(grantRoute, async (route) => {
    if (!route.request().headers()['x-allrice-expected-session-id'])
      return route.fallback();
    checking.resolve();
    await releaseGrant.promise;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: 'event: ready\ndata: {}\n\n',
    });
  });
  try {
    await ai.first().click();
    await workspace.waitFor({ state: 'hidden' });
    await editor.waitFor();
    await observe('the thread-bound draft grant stream', checking.promise);
    expect(await editor.innerHTML()).toBe(before);
    releaseGrant.resolve();
    await page
      .getByText('暂时无法填入选题草稿，请重试。', { exact: true })
      .waitFor();
    expect(await editor.innerHTML()).toBe(before);
  } finally {
    releaseGrant.resolve();
    await page.unroute(grantRoute);
  }

  const contextRoute = (url: URL) =>
    url.pathname === workspacePath + '/context';
  async function duringDraftVerification(
    complete: (release: () => void) => Promise<void>,
    beforeClick?: () => Promise<void>,
  ) {
    await reopenTopics();
    await workspace.getByText('栏目', { exact: true }).waitFor();
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(contextRoute, async (route) => {
      pending.resolve();
      await release.promise;
      await route.fallback().catch(() => {});
    });
    try {
      await beforeClick?.();
      await ai.first().click();
      await editor.waitFor();
      await observe('the draft context read', pending.promise);
      await complete(release.resolve);
    } finally {
      release.resolve();
      await page.unroute(contextRoute);
    }
  }
  async function expectAbandonedDraft(supersede: () => Promise<void>) {
    await duringDraftVerification(async (release) => {
      const aborted = page.waitForEvent('requestfailed', (request) =>
        contextRoute(new URL(request.url())),
      );
      await supersede();
      release();
      await aborted;
      expect(await editor.innerHTML()).toBe(before);
      expect(page.url()).toBe(threadUrl);
    });
  }
  await expectAbandonedDraft(cancelNavigation);
  await expectAbandonedDraft(async () => {
    const details = await openDetailsDialog();
    await expect
      .poll(() => details.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);
  });
  await page.keyboard.press('Escape');

  await duringDraftVerification(
    async (release) => {
      await editor.focus();
      await editor.evaluate((el) => {
        const selection = window.getSelection();
        if (selection) {
          selection.selectAllChildren(el);
          selection.collapseToEnd();
        }
      });
      const aborted = page.waitForEvent('requestfailed', (request) =>
        contextRoute(new URL(request.url())),
      );
      await editor.press('Shift+ArrowLeft');
      expect(
        await page.locator('html').getAttribute('data-brand-draft-key-abort'),
      ).toBe('false:true');
      await aborted;
      release();
      expect(await editor.innerHTML()).toBe(before);
      expect(await page.evaluate(() => getSelection()?.toString())).toBe('。');
    },
    () =>
      page.evaluate((path) => {
        const original = window.fetch;
        let signal: AbortSignal | null | undefined;
        window.fetch = (resource, init) => {
          const request = resource instanceof Request ? resource : undefined;
          if (
            new URL(request?.url ?? String(resource), location.href)
              .pathname === path
          ) {
            signal = init?.signal ?? request?.signal;
            window.fetch = original;
          }
          return original(resource, init);
        };
        document.addEventListener(
          'keydown',
          function observeArrow(event) {
            if (event.key !== 'ArrowLeft' || !event.shiftKey) return;
            document.removeEventListener('keydown', observeArrow, true);
            // Read the same signal before the product listener and at the target.
            const beforeKey = signal?.aborted;
            event.target?.addEventListener(
              'keydown',
              () => {
                document.documentElement.dataset.brandDraftKeyAbort = `${beforeKey}:${signal?.aborted}`;
              },
              { capture: true, once: true },
            );
          },
          true,
        );
      }, workspacePath + '/context'),
  );

  await duringDraftVerification(async () => page.keyboard.press('Shift'));
  await workspace.waitFor({ state: 'hidden' });
  await expect
    .poll(() => editor.innerText())
    .toMatch(
      /保留这份尚未发送的账号草稿。[\s\S]*行业热点[\s\S]*已启用「品牌选题」工作流时/,
    );
  await expect
    .poll(() => editor.evaluate((el) => el === document.activeElement))
    .toBe(true);
  expect(page.url()).toBe(threadUrl);
  expect(promptCount()).toBe(sent);
  await capture('topic-draft');
  await editor.fill('保留这份尚未发送的账号草稿。');

  const topicsRead = (url: URL) =>
    url.pathname === workspacePath && url.searchParams.get('view') === 'topics';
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
  expect(await ai.isEnabled()).toBe(true);
  expect(await addTopic.isEnabled()).toBe(true);
  await workspace.getByRole('button', { name: '重试', exact: true }).click();
  await workspace.getByText('还没有选题', { exact: true }).waitFor();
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
  const name = '品牌账号工作台验收.txt';
  const bytes = Buffer.from('账号主区通过授权接口下载这份原件。');
  await workspace.getByRole('button', { name: '上传参考资料' }).click();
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
  const historyTarget = new URL(threadUrl);
  const pendingThread = crypto.randomUUID();
  historyTarget.searchParams.set('threadId', pendingThread);
  const selecting = Promise.withResolvers<void>();
  const releaseSelection = Promise.withResolvers<void>();
  const selectRoute = (url: URL) =>
    url.pathname === '/api/v1/d-entry/account/select';
  await page.route(selectRoute, async (route) => {
    if (route.request().postDataJSON()?.selection?.threadId !== pendingThread)
      return route.fallback();
    selecting.resolve();
    await releaseSelection.promise;
    await route.fulfill({ status: 404 });
  });
  try {
    await page.evaluate((backUrl) => {
      const current = location.href;
      history.pushState(history.state, '', backUrl);
      history.pushState(history.state, '', current);
    }, historyTarget.href);
    await page.goBack();
    await observe('the pending history selection', selecting.promise);
    await ai.first().click();
    await workspace
      .getByRole('alert')
      .getByText('当前对话已切换，请重新打开品牌自媒体。')
      .waitFor();
    expect(page.url()).toBe(historyTarget.href);
    expect(await workspace.isVisible()).toBe(true);
    releaseSelection.resolve();
    await page.waitForURL(threadUrl);
  } finally {
    releaseSelection.resolve();
    await page.unroute(selectRoute);
  }
  await workspace.getByRole('tab', { name: '文章库' }).click();
  await workspace.getByRole('button', { name: title, exact: true }).click();
  await workspace.getByRole('button', { name: '排期', exact: true }).click();
  await page.getByRole('dialog', { name: '修改排期' }).waitFor();
  await revoke();
  await workspace.waitFor({ state: 'hidden' });
  await page
    .getByRole('dialog', { name: '修改排期' })
    .waitFor({ state: 'hidden' });
  expect(await editor.innerHTML()).toBe(before);
  await openShelf();
  await card.getByText('未启用', { exact: true }).waitFor();
  expect(await launch.count()).toBe(0);
  await back.click();
}
