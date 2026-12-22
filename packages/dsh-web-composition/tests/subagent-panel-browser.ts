import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Page, type WebSocketRoute } from 'playwright-core';
import { expect, it } from 'vitest';
import { createBrowserArtifacts } from './browser-artifacts';
import { startInstalledProfile } from './installed-profile';

const rootId = 'session-00000000-0000-4000-8000-000000000086';
const labels = ['调研 A', '调研 B'];

const panelToggle = (page: Page) =>
  page.locator('button[data-session-panel-toggle]');
const subagentSection = (page: Page) =>
  page.getByRole('region', { name: '子智能体', exact: true });

export async function setSessionPanelVisible(page: Page, visible: boolean) {
  const toggle = panelToggle(page);
  const panel = page.getByRole('complementary', { name: '会话面板' });
  const settled = panel.and(
    page.locator('[data-session-panel]:not([data-session-panel-motion])'),
  );
  await expect
    .poll(
      async () => {
        if ((await toggle.getAttribute('aria-expanded')) !== String(visible))
          await toggle.click();
        return {
          expanded: await toggle.getAttribute('aria-expanded'),
          panel: await (visible ? settled : panel).isVisible(),
        };
      },
      { timeout: 5000 },
    )
    .toEqual({ expanded: String(visible), panel: visible });
}

const activityRow = (page: Page, label: string) =>
  subagentSection(page)
    .getByRole('listitem')
    .filter({
      has: page.getByText(label, { exact: true }),
    });

const activityDetails = async (page: Page, label: string) => {
  await activityRow(page, label).getByText(label, { exact: true }).hover();
  const details = page.locator('[data-session-panel-details]').filter({
    has: page.getByText(label, { exact: true }),
  });
  await details.waitFor();
  return details;
};

// Drive real DSH activations with a deterministic LLM and file barriers. The
// browser receives the installed Host protocol while the model controls timing.
const parallelHost = `
import { access, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { argv, cwd } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const require = createRequire(argv[1]);
const { LlmAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href);
export const inject = ['agents', 'llm', 'sessionController', 'subagents'];
const labels = ${JSON.stringify(labels)};
const path = (name) => new URL(name, import.meta.url);
const text = (value) => [{ type: 'text', text: value }];
async function waitFor(name, signal) {
  while (true) {
    signal.throwIfAborted();
    if (await access(path(name)).then(() => true, () => false)) return;
    await delay(20, undefined, { signal });
  }
}
async function publish(name, value) {
  await writeFile(path(name + '.tmp'), JSON.stringify(value));
  await rename(path(name + '.tmp'), path(name));
}
class FixtureModel extends LlmAdapter {
  calls = new Map();
  async listModels() {
    return [{ provider: 'parallel-fixture', id: 'fixture', name: 'fixture' }];
  }
  async *stream({ sessionId, signal, messages }) {
    const label = messages.flatMap((message) => message.content)
      .find((part) => part.type === 'text' && labels.includes(part.text))?.text;
    if (label) {
      const turn = (this.calls.get(sessionId) ?? 0) + 1;
      this.calls.set(sessionId, turn);
      await Promise.all([
        waitFor('finish-' + Math.min(turn, 2), signal),
        ...(turn === 1 ? [delay(label === labels[0] ? 1100 : 2100, undefined, { signal })] : []),
      ]);
      if (turn > 1) throw Error('Deterministic model failure');
    }
    const block = { type: 'text', text: label ? label + ' 完成' : '主会话已就绪' };
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: block.text };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'usage', usage: { inputTokens: label === labels[0] ? 63 : 132, outputTokens: 17 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}
export function apply(ctx) {
  ctx.effect(() => {
    const abort = new AbortController();
    const signal = abort.signal;
    const reasons = new Map();
    const stop = ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') reasons.set(session.id, event.data.reason.kind);
    });
    const task = (async () => {
      ctx.llm.registerAdapter(['parallel-fixture'], new FixtureModel());
      const { sessionId } = await ctx.sessionController.create({
        sessionId: '${rootId}',
        cwd: cwd(),
        agentPreset: 'standard',
      });
      const parent = ctx.agents.get(sessionId);
      await ctx.sessionController.prompt({
        sessionId, mode: 'queue', requestId: 'fixture-first-prompt', content: text('开始'),
      }, signal);
      await parent.whenIdle();
      await publish('parent', parent.id);
      await waitFor('start', signal);
      const children = await Promise.all(labels.map((label) => ctx.subagents.startActivation({
        provider: 'spawn', label, signal, delivery: 'caller',
        parent, prompt: text(label),
      })));
      const ids = children.map(({ childId }) => childId);
      await publish('children', ids);
      await Promise.all(children.map(({ result }) => result));
      const snapshots = () => Promise.all(ids.map((sessionId) => ctx.sessionController.projections({ sessionId }, signal)));
      await publish('first', await snapshots());
      await waitFor('resume', signal);
      await Promise.all(ids.map((id, index) => ctx.subagents.sendMessage(parent, id, text(labels[index]), { signal })));
      await waitFor('cancel', signal);
      ctx.subagents.interrupt(ids[0], { kind: 'ancestor', agent: parent });
      await publish('cancelled', ids[0]);
      await waitFor('finish-2', signal);
      while (ids.some((id) => ctx.agents.get(id)))
        await delay(20, undefined, { signal });
      await publish('second', { cuts: await snapshots(), reasons: ids.map((id) => reasons.get(id)) });
    })().catch(async (error) => {
      if (!signal.aborted) await writeFile(path('error'), error.stack ?? String(error));
    });
    return async () => {
      abort.abort();
      stop();
      await task;
    };
  });
}
`;

type Cut = {
  kind: 'sequenced';
  asOfSeq: number;
  values: {
    subagentTiming: { settledMs: number; lastTurnCompleted: boolean };
    tokenUsage: Record<string, number>;
  };
};

function registerParallelCompletion() {
  it('updates both parallel children through completion and reconnect without opening a drawer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pr16c-browser-'));
    try {
      const source = join(directory, 'host.mjs');
      await writeFile(source, parallelHost);
      const host = await startInstalledProfile(undefined, {
        fixtureGlobals: { __allriceSubagentFixtureRoot: rootId },
        hostFixture: {
          source: pathToFileURL(source),
          patch: [
            {
              id: 'agent-default-model',
              config: { provider: 'parallel-fixture', model: 'fixture' },
            },
          ],
        },
      });
      const fixture = (name: string) => join(host.root, 'fixture-plugin', name);
      const step = (name: string) => writeFile(fixture(name), '');
      const read = async <T>(name: string): Promise<T> => {
        await expect
          .poll(
            async () => {
              const error = await readFile(fixture('error'), 'utf8').catch(
                () => undefined,
              );
              if (error) throw Error(error);
              return access(fixture(name)).then(
                () => true,
                () => false,
              );
            },
            { timeout: 10_000 },
          )
          .toBe(true);
        return JSON.parse(await readFile(fixture(name), 'utf8'));
      };
      try {
        const browser = await chromium.launch({
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        try {
          const page = await browser.newPage({
            viewport: { width: 1440, height: 1000 },
          });
          page.setDefaultTimeout(10_000);
          const sockets: WebSocketRoute[] = [];
          const requests: string[] = [];
          type TimingFrame = { streamId: string; value: { seq: number } };
          const priorTiming = new Map<string, TimingFrame>();
          const replayAfterTerminal = new Map<string, TimingFrame>();
          const replayed = new Set<string>();
          let reconnect: Promise<void> | undefined;
          await page.routeWebSocket('**/api/remote.mux', async (route) => {
            await reconnect;
            const hostSocket = route.connectToServer();
            sockets.push(route);
            route.onMessage((raw) => {
              requests.push(String(raw));
              hostSocket.send(raw);
            });
            hostSocket.onMessage((raw) => {
              const frame = JSON.parse(String(raw));
              const delta = frame.value;
              route.send(raw);
              const timing =
                delta?.type === 'projection' &&
                delta.changes?.find(
                  ({ key }: { key: string }) => key === 'subagentTiming',
                )?.val;
              if (timing) {
                priorTiming.set(delta.sessionId, frame);
                const old = replayAfterTerminal.get(delta.sessionId);
                if (old && timing.lastTurnCompleted === true) {
                  replayAfterTerminal.delete(delta.sessionId);
                  route.send(JSON.stringify(old));
                  replayed.add(delta.sessionId);
                }
              }
            });
          });
          page.on('request', (request) => {
            requests.push(request.url() + (request.postData() ?? ''));
          });
          await page.goto(host.authUrl);
          const proceed = page.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          await proceed
            .waitFor({ state: 'visible', timeout: 5000 })
            .catch(() => undefined);
          if (await proceed.isVisible()) await proceed.click();
          await page.goto(host.origin);
          await read('parent');
          await page.waitForFunction(() => !!window.__allriceCompositionTest);
          await page.evaluate(
            (id) => window.__allriceCompositionTest!.openSession(id),
            rootId,
          );
          await page.getByText('主会话已就绪', { exact: true }).waitFor();
          await step('start');
          const childIds = await read<string[]>('children');
          const rows = labels.map((label) => activityRow(page, label));
          await setSessionPanelVisible(page, true);
          await subagentSection(page)
            .getByText('共 2 项', { exact: true })
            .waitFor();
          const expectRunning = async () => {
            for (const row of rows)
              await row.getByRole('img', { name: /^正在运行/ }).waitFor();
          };
          const verify = async (cuts: Cut[], completed: boolean) => {
            for (const [index, cut] of cuts.entries()) {
              const { subagentTiming, tokenUsage } = cut.values;
              expect(cut.kind).toBe('sequenced');
              expect(subagentTiming.lastTurnCompleted).toBe(completed);
              const tokens = Object.values(tokenUsage).reduce(
                (sum, n) => sum + n,
                0,
              );
              const seconds = Math.floor(subagentTiming.settledMs / 1000);
              await rows[index]!.getByRole('img', {
                name: completed ? /^已完成/ : /^当前未运行/,
              }).waitFor();
              const details = await activityDetails(page, labels[index]!);
              await details
                .getByText(tokens + ' tok', { exact: true })
                .waitFor();
              await details
                .getByText(seconds + '秒', { exact: true })
                .waitFor();
            }
          };
          await expectRunning();
          await expect
            .poll(() => childIds.every((id) => priorTiming.has(id)))
            .toBe(true);
          for (const id of childIds)
            replayAfterTerminal.set(id, priorTiming.get(id)!);
          await setSessionPanelVisible(page, false);
          await step('finish-1');
          const first = await read<Cut[]>('first');
          await expect.poll(() => replayed.size).toBe(2);
          await setSessionPanelVisible(page, true);
          await verify(first, true);
          expect(
            first.map(({ values }) => values.tokenUsage.uncachedInputTokens),
          ).toEqual([63, 132]);
          expect(
            first[0]!.values.subagentTiming.settledMs,
          ).toBeGreaterThanOrEqual(1000);
          expect(
            first[1]!.values.subagentTiming.settledMs,
          ).toBeGreaterThanOrEqual(2000);
          await step('resume');
          await expectRunning();
          await setSessionPanelVisible(page, false);
          const connections = sockets.length;
          const reconnectGate = Promise.withResolvers<void>();
          reconnect = reconnectGate.promise;
          try {
            await sockets
              .at(-1)!
              .close({ code: 4012, reason: 'test reconnect' });
            await step('cancel');
            await read('cancelled');
            await step('finish-2');
            const second = await read<{ cuts: Cut[]; reasons: string[] }>(
              'second',
            );
            expect(second.reasons).toEqual(['aborted', 'error']);
            expect(
              second.cuts.every(
                ({ asOfSeq }, i) => asOfSeq > first[i]!.asOfSeq,
              ),
            ).toBe(true);
            expect(sockets).toHaveLength(connections);
            reconnect = undefined;
            reconnectGate.resolve();
            await expect
              .poll(() => sockets.length)
              .toBeGreaterThan(connections);
            await setSessionPanelVisible(page, true);
            await verify(second.cuts, false);
          } finally {
            reconnectGate.resolve();
          }
          expect(
            requests.filter((request) =>
              childIds.some((id) => request.includes(id)),
            ),
          ).toEqual([]);
          expect(
            await page.locator('[data-sidebar-chat]:visible').count(),
          ).toBe(0);
        } finally {
          await browser.close();
        }
      } finally {
        await host.close();
      }
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  }, 90_000);
}

export function registerSubagentPanelBrowserTest() {
  registerParallelCompletion();
  it('keeps the parent draft and follows both native child modes read-only across reconnect', async () => {
    const host = await startInstalledProfile(undefined, {
      fixtureGlobals: { __allriceSubagentFixtureRoot: rootId },
      hostFixture: {
        source: new URL('./fixtures/subagent-host.js', import.meta.url),
        patch: [],
      },
    });
    const fixture = (name: string) => join(host.root, 'fixture-plugin', name);
    try {
      await expect
        .poll(async () => {
          const error = await readFile(fixture('fixture-error'), 'utf8').catch(
            () => undefined,
          );
          if (error) throw new Error(error);
          return access(fixture('root-ready')).then(
            () => true,
            () => false,
          );
        })
        .toBe(true);
      const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      });
      try {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 1000 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
        });
        page.setDefaultTimeout(15_000);
        const sockets: WebSocketRoute[] = [];
        let reconnectGate: Promise<void> | undefined;
        await page.routeWebSocket('**/api/remote.mux', async (route) => {
          await reconnectGate;
          route.connectToServer();
          sockets.push(route);
        });
        try {
          await page.goto(host.authUrl);
          const proceed = page.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          await proceed
            .waitFor({ state: 'visible', timeout: 5000 })
            .catch(() => undefined);
          if (await proceed.isVisible()) await proceed.click();
          await page.goto(host.origin);
          await page.waitForFunction(() => !!window.__allriceCompositionTest);
          await page.evaluate(
            (id) => window.__allriceCompositionTest!.openSession(id),
            rootId,
          );
          const root = page.getByText('主对话历史仍在。', { exact: true });
          await root.waitFor();
          await setSessionPanelVisible(page, true);
          expect(await subagentSection(page).count()).toBe(0);
          const editor = page.getByRole('textbox', {
            name: /发消息或创建任务/,
          });
          const draft = '这里是没有发送的主会话草稿';
          await editor.fill(draft);
          await writeFile(fixture('add-children'), '');
          const two = panelToggle(page);
          await subagentSection(page)
            .getByText('共 2 项', { exact: true })
            .waitFor();
          const entries = page
            .getByLabel('工作台入口', { exact: true })
            .filter({ visible: true });
          await entries.waitFor();
          const next = await entries.boundingBox();
          const catalog = await two.boundingBox();
          expect(catalog!.x + catalog!.width).toBeLessThanOrEqual(next!.x);
          const label = process.env.ALLRICE_RUN_SUBAGENT_ARTIFACTS;
          const artifacts = label
            ? await createBrowserArtifacts(
                join(process.env.HOME!, '..', 'evidence', label),
              )
            : undefined;
          if (artifacts)
            console.info(
              'Native subagent Chromium evidence:',
              artifacts,
              browser.version(),
            );
          const oneShotLabel = '核对销售记录';
          const continuableLabel = '持续整理会议纪要和行动清单';
          const first = activityRow(page, oneShotLabel);
          const second = activityRow(page, continuableLabel);
          for (const mode of ['light', 'dark'] as const) {
            await page.evaluate(
              (theme) => window.__allriceCompositionTest!.setTheme(theme),
              mode,
            );
            await page.waitForFunction(
              (dark) =>
                document.body.hasAttribute('data-ds-dark-theme') === dark,
              mode === 'dark',
            );
            await setSessionPanelVisible(page, false);
            if (artifacts)
              await page.screenshot({
                path: join(artifacts, 'catalog-' + mode + '.png'),
                animations: 'disabled',
              });
            await setSessionPanelVisible(page, true);
            await first.getByRole('img', { name: '已完成 · 一次性' }).waitFor();
            await second
              .getByRole('img', { name: '已完成 · 可继续' })
              .waitFor();
            for (const label of [oneShotLabel, continuableLabel]) {
              const details = await activityDetails(page, label);
              await details.getByText('120 tok', { exact: true }).waitFor();
              await details.getByText('1秒', { exact: true }).waitFor();
            }
            if (artifacts)
              await page.screenshot({
                path: join(artifacts, 'catalog-expanded-' + mode + '.png'),
                animations: 'disabled',
              });
          }
          await setSessionPanelVisible(page, false);
          const setOrderProbe = (visible: boolean) =>
            page.evaluate(
              (value) =>
                Reflect.get(
                  window.__allriceCompositionTest!,
                  'setHeaderOrderProbe',
                )(value),
              visible,
            );
          await setOrderProbe(true);
          const orderFive = page.getByText('标题栏顺序测试', { exact: true });
          await orderFive.waitFor();
          const [left, middle, right] = await Promise.all(
            [orderFive, two, entries].map((item) => item.boundingBox()),
          );
          expect(left!.x + left!.width).toBeLessThanOrEqual(middle!.x);
          expect(middle!.x + middle!.width).toBeLessThanOrEqual(right!.x);
          await setOrderProbe(false);
          const sidebar = page.locator('[data-sidebar-chat]:visible');
          const openChild = async (
            label: string,
            text: string,
            control: 'body' | 'sidebar',
          ) => {
            const row = activityRow(page, label);
            const button =
              control === 'body'
                ? row.getByRole('button', { name: /^已完成/ })
                : row.getByRole('button', {
                    name: '在侧边栏打开 ' + label,
                    exact: true,
                  });
            await setSessionPanelVisible(page, true);
            await button.click();
            await sidebar.getByText(text, { exact: true }).waitFor();
            await sidebar
              .getByText('只读会话 · 由主员工安排后续工作', { exact: true })
              .waitFor();
            expect(await sidebar.getByRole('textbox').count()).toBe(0);
            await page.getByRole('tab', { name: new RegExp(label) }).waitFor();
            await root.waitFor();
          };
          await openChild(oneShotLabel, '单次任务核对完成。', 'body');
          await openChild(continuableLabel, '持续任务已记录结论。', 'sidebar');
          const oneShot = page.getByRole('tab', { name: /核对销售记录/ });
          const continuable = page.getByRole('tab', {
            name: /持续整理会议纪要和行动清单/,
          });
          const oneShotReply = sidebar.getByText('单次任务核对完成。', {
            exact: true,
          });
          const continuableReply = sidebar.getByText('持续任务已记录结论。', {
            exact: true,
          });
          const liveReply = sidebar.getByText('子任务实时补充已到达。', {
            exact: true,
          });
          await writeFile(fixture('child-live'), '');
          await liveReply.waitFor();
          await oneShot.click();
          await oneShotReply.waitFor();
          await continuableReply.waitFor({ state: 'hidden' });
          expect(await liveReply.count()).toBe(0);
          expect(await oneShot.getAttribute('aria-selected')).toBe('true');
          await continuable.click();
          await continuableReply.waitFor();
          await oneShotReply.waitFor({ state: 'hidden' });
          expect(await continuable.getAttribute('aria-selected')).toBe('true');
          await liveReply.waitFor();
          expect(await liveReply.count()).toBe(1);
          const connections = sockets.length;
          expect(connections).toBeGreaterThan(0);
          const reconnect = Promise.withResolvers<void>();
          reconnectGate = reconnect.promise;
          try {
            await sockets
              .at(-1)!
              .close({ code: 4012, reason: 'isolated reconnect' });
            await writeFile(fixture('child-reconnect'), '');
            await expect
              .poll(() =>
                access(fixture('child-reconnect-ready')).then(
                  () => true,
                  () => false,
                ),
              )
              .toBe(true);
            expect(sockets).toHaveLength(connections);
          } finally {
            reconnectGate = undefined;
            reconnect.resolve();
          }
          await expect.poll(() => sockets.length).toBeGreaterThan(connections);
          const replay = sidebar.getByText('子任务在重连后仍完整。', {
            exact: true,
          });
          await replay.waitFor();
          expect(await replay.count()).toBe(1);
          expect(await liveReply.count()).toBe(1);
          for (const width of [1440, 390])
            for (const theme of ['light', 'dark'] as const) {
              await page.setViewportSize({ width, height: 1000 });
              await page.evaluate(
                (mode) => window.__allriceCompositionTest!.setTheme(mode),
                theme,
              );
              await replay.waitFor();
              expect(await sidebar.getByRole('textbox').count()).toBe(0);
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth),
              ).toBeLessThanOrEqual(width);
              if (
                artifacts ||
                process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR
              ) {
                const target =
                  artifacts ??
                  resolve(process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR!);
                await mkdir(target, { recursive: true });
                await page.screenshot({
                  path: join(target, `subagent-${width}-${theme}.png`),
                  animations: 'disabled',
                });
              }
            }
          await page.setViewportSize({ width: 1440, height: 1000 });
          expect(await editor.textContent()).toContain(draft);
          await root.waitFor();
        } catch (error) {
          console.info(
            'Isolated rc.2 sidebar state:\n' +
              (await page.locator('body').ariaSnapshot()).slice(0, 12000),
          );
          console.info(
            'Isolated native fixture error:',
            await readFile(fixture('fixture-error'), 'utf8').catch(
              () => 'none',
            ),
          );
          throw error;
        }
      } finally {
        await browser.close();
      }
    } finally {
      await host.close();
    }
  }, 90_000);
}
