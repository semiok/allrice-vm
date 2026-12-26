import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  brandMediaRelease,
  materialsSciencePackRelease,
} from '@allrice/contracts';
import { join } from 'node:path';
import type { Locator, Page, Route } from 'playwright-core';
import { expect } from 'vitest';
import { createBrowserArtifacts } from './browser-artifacts';
import { compareSidebarPixels } from './sidebar-pixels';
import { industryPackChangedEvent } from '../src/employee-science-pack-http';

type GuidePaint = {
  sessionId: string;
  home: boolean;
  cards: string[];
  subtitle: string;
  brandAction: boolean;
};

type ComposerFrame = {
  sessionId: string | undefined;
  phase: string;
  bottom: number;
  hasGuide: boolean;
  hasBrandBox: boolean;
  hasStats: boolean;
};

declare global {
  interface Window {
    __newSessionGuidePaints?: () => GuidePaint[];
    __newSessionComposerFrames?: () => ComposerFrame[];
  }
}

export function composerBottom(page: Page) {
  return page
    .locator('[data-composer-card]')
    .evaluate((card) => card.getBoundingClientRect().bottom);
}

export const nativeConversation = (page: Page) =>
  page.locator(
    '[data-conversation-content][data-conversation-variant="main"][data-conversation-session]',
  );

async function expectShortGuideCard(card: Locator, draft: string) {
  const geometry = await card.evaluate((button) => {
    const scroll = button.closest<HTMLElement>('[data-allrice-guide-scroll]')!;
    const area = scroll.getBoundingClientRect();
    const before = button.getBoundingClientRect();
    if (area.height > 0) {
      scroll.scrollBy({
        top: before.y + before.height / 2 - area.y - area.height / 2,
        behavior: 'instant',
      });
    }
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(
      rect.x + rect.width / 2,
      rect.y + rect.height / 2,
    );
    const usableHeight = area.height > 0;
    const clickable = button.contains(hit);
    const chain = [];
    if (!usableHeight || !clickable) {
      for (
        let node: HTMLElement | null = scroll;
        node;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        chain.push({
          element:
            node.getAttribute('data-slot') || node.className || node.tagName,
          box: node.getBoundingClientRect().toJSON(),
          display: style.display,
          flex: style.flex,
          minHeight: style.minHeight,
          overflowY: style.overflowY,
          scrollHeight: node.scrollHeight,
          scrollTop: node.scrollTop,
        });
      }
    }
    const composer = button
      .closest('[data-conversation-content]')!
      .querySelector('[data-composer-card]')!;
    const inputScroll = composer.querySelector('[data-input-scroll]')!;
    return {
      usableHeight,
      clickable,
      area: area.toJSON(),
      card: rect.toJSON(),
      hit: hit
        ? { tag: hit.tagName.toLowerCase(), class: hit.getAttribute('class') }
        : null,
      composer: composer.getBoundingClientRect().toJSON(),
      inputScroll: {
        clientHeight: inputScroll.clientHeight,
        scrollHeight: inputScroll.scrollHeight,
        maxHeight: getComputedStyle(inputScroll).maxHeight,
      },
      chain,
    };
  });
  const { usableHeight, clickable } = geometry;
  expect(
    { usableHeight, clickable },
    `${draft} ${JSON.stringify(geometry)}`,
  ).toEqual({ usableHeight: true, clickable: true });
  return geometry;
}

export async function verifyDraftComposerParity(
  page: Page,
  options: {
    openDraft(): Promise<void>;
    matchDraftModel?(): Promise<void>;
    openNative(): Promise<void>;
    setTheme(mode: 'light' | 'dark'): Promise<void>;
    nativeAccent: string;
    draftAccent: string;
  },
) {
  const viewport = page.viewportSize()!;
  const evidenceParent =
    process.env.ALLRICE_DRAFT_COMPOSER_ARTIFACT_DIR ??
    process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
  const artifacts = evidenceParent
    ? await createBrowserArtifacts(evidenceParent)
    : undefined;
  const native = page.locator('[data-composer-card]:visible');
  const draft = nativeConversation(page).locator(
    '[data-composer-card]:visible',
  );
  const switchName = '当前会话的团队协作';
  const states = [
    { text: '' },
    { text: '核对目录\n保留上下文\n记录结果' },
    {
      text: Array.from({ length: 20 }, (_, i) => `记录 ${i + 1}`).join('\n'),
    },
  ];

  const read = (card: Locator, local: boolean) => {
    const accent = local ? options.draftAccent : options.nativeAccent;
    return card.evaluate(async (card, accent) => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const input = card.querySelector('[data-composer-input]')!;
      const scroll = card.querySelector('[data-input-scroll]')!;
      const row = card.lastElementChild!;
      const tools = row.firstElementChild!;
      const trailing = row.lastElementChild!;
      const attach = tools.querySelector('button')!;
      const send = trailing.lastElementChild!;
      const model = trailing.querySelector('[aria-haspopup="menu"]')!;
      const effort = model.querySelector(':scope > span:nth-of-type(2)');
      const modelName = model.querySelector('[data-model-id]');
      const placeholder = input.nextElementSibling;
      const bounds = card.getBoundingClientRect();
      const shape = (node: Element) => {
        const { left, top, right, bottom, width, height } =
          node.getBoundingClientRect();
        return { left, top, right, bottom, width, height };
      };
      const css = (node: Element, keys: string[]) => {
        const style = getComputedStyle(node);
        return keys.map((key) => style.getPropertyValue(key));
      };
      const probe = document.createElement('span');
      probe.hidden = true;
      card.append(probe);
      const fill = `color-mix(in srgb, ${accent} 54%, black)`;
      probe.style.backgroundColor = fill;
      const expectedSend = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        expectedSend,
        cardBox: shape(card),
        bottom: innerHeight - bounds.bottom,
        viewport: [innerWidth, document.documentElement.scrollWidth],
        card: css(card, [
          'border-top-width',
          'border-radius',
          'background-color',
          'box-shadow',
          'row-gap',
          'padding-top',
        ]),
        input: {
          box: shape(input),
          style: css(input, [
            'font-family',
            'font-size',
            'line-height',
            'padding',
            'min-height',
            'color',
            'caret-color',
          ]),
        },
        scroll: {
          box: shape(scroll),
          style: css(scroll, ['margin-right', 'overflow-y', 'max-height']),
          scrollable: scroll.scrollHeight > scroll.clientHeight,
        },
        row: {
          box: shape(row),
          style: css(row, ['padding', 'flex-wrap', 'gap', 'justify-content']),
        },
        groups: [css(tools, ['column-gap']), css(trailing, ['column-gap'])],
        placeholder:
          placeholder && getComputedStyle(placeholder).visibility === 'visible'
            ? {
                box: shape(placeholder),
                style: css(placeholder, ['color', 'font-size', 'line-height']),
              }
            : null,
        model: {
          box: shape(model),
          name: modelName
            ? { box: shape(modelName), text: modelName.textContent }
            : null,
          style: css(model, [
            'font-size',
            'line-height',
            'font-weight',
            'padding',
            'gap',
          ]),
          effort:
            effort &&
            getComputedStyle(effort).display !== 'none' &&
            getComputedStyle(effort.parentElement!).display !== 'none'
              ? {
                  box: shape(effort),
                  clipped: effort.scrollWidth > effort.clientWidth,
                  text: effort.textContent,
                }
              : null,
        },
        attach: {
          box: shape(attach),
          style: css(attach, ['background-color', 'color']),
        },
        send: {
          box: shape(send),
          style: css(send, ['background-color', 'transform']),
        },
      };
    }, accent);
  };

  const results: {
    width: number;
    theme: string;
    state: number;
    stock: Awaited<ReturnType<typeof read>>;
    local: Awaited<ReturnType<typeof read>>;
  }[] = [];
  try {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const theme of ['light', 'dark'] as const) {
        await options.setTheme(theme);
        await page.waitForFunction(
          (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
          theme === 'dark',
        );
        await page.evaluate(() => document.fonts.ready);
        const stock = [];
        await native.waitFor();
        await native
          .locator('[aria-haspopup="menu"] [data-model-id]')
          .waitFor({ state: 'attached' });
        for (const [index, { text }] of states.entries()) {
          const editor = native.locator(
            '[data-composer-input][contenteditable="true"]',
          );
          await editor.fill(text);
          await page.mouse.move(0, 0);
          stock.push(await read(native, false));
          if (artifacts && index < 2)
            await native.screenshot({
              path: join(artifacts, `native-${width}-${theme}-${index}.png`),
              animations: 'disabled',
            });
        }
        await clearGuideDraft(native.locator('[data-composer-input]'));
        await options.openDraft();
        expect(
          await page
            .locator(
              '[data-allrice-session-draft], [data-allrice-draft-overlay]',
            )
            .count(),
        ).toBe(0);
        const toggle = draft.getByRole('switch', { name: switchName });
        expect(await toggle.count()).toBe(0);
        expect(
          await native.getByRole('switch', { name: switchName }).count(),
        ).toBe(0);
        const editor = draft.getByRole('textbox');
        await draft.locator('[aria-haspopup="menu"] [data-model-id]').waitFor({
          state: 'attached',
        });
        await expect
          .poll(() =>
            editor.evaluate((node) => document.activeElement === node),
          )
          .toBe(true);
        await options.matchDraftModel?.();
        for (const [index, { text }] of states.entries()) {
          await editor.fill(text);
          // An empty native paragraph contains a structural line break.
          await expect
            .poll(() => (text ? editor.innerText() : editor.textContent()))
            .toBe(text);
          await page.mouse.move(0, 0);
          let local = await read(draft, true);
          const shadow = stock[index]!.card[3];
          // The native workspace-picker stroke can still be present while
          // the new composer replaces that view. Sample the settled card.
          if (local.card[3] !== shadow)
            await expect
              .poll(async () => {
                local = await read(draft, true);
                return local.card[3];
              })
              .toBe(shadow);
          results.push({
            width,
            theme,
            state: index,
            stock: stock[index]!,
            local,
          });
          if (index === 0) {
            const { left, right, top } = local.cardBox;
            const clip = {
              x: Math.ceil(left),
              y: Math.floor(top) - 40,
              width: Math.floor(right) - Math.ceil(left),
              height: 40,
            };
            const shadow = await page.screenshot({
              clip,
              animations: 'disabled',
              ...(artifacts && {
                path: join(artifacts, `draft-${width}-${theme}-shadow.png`),
              }),
            });
            const frame =
              '[data-conversation-variant="main"] [data-composer-card]';
            let painted = shadow;
            if (theme === 'dark') {
              // DSH's 3% black blur rounds to the surface color in dark mode.
              // Increase contrast for this capture with the same shadow geometry.
              const probe = local.card[3]!.replaceAll(
                'rgba(0, 0, 0, 0.03)',
                'rgba(255, 255, 255, 0.8)',
              );
              expect(probe).not.toBe(local.card[3]);
              painted = await page.screenshot({
                clip,
                animations: 'disabled',
                style: `${frame} { box-shadow: ${probe} !important; }`,
              });
            }
            const flat = await page.screenshot({
              clip,
              animations: 'disabled',
              style: `${frame} { box-shadow: none !important; }`,
            });
            const pixels = compareSidebarPixels(flat, painted);
            expect(pixels.dimensionsMatch).toBe(true);
            expect(
              pixels.firstDifference?.y ?? clip.height,
              `${width} ${theme} draft shadow above the border`,
            ).toBeLessThan(clip.height - 1);
          }
          if (artifacts && index < 2)
            await draft.screenshot({
              path: join(artifacts, `draft-${width}-${theme}-${index}.png`),
              animations: 'disabled',
            });
        }
        await clearGuideDraft(editor);
        if (width === 390 && theme === 'light') {
          const model = draft.locator('[aria-haspopup="menu"]');
          await model.hover();
          expect(
            await model.evaluate((node) => {
              const style = getComputedStyle(node);
              return {
                height: style.height,
                background: style.backgroundColor,
              };
            }),
          ).toEqual({
            height: '28px',
            background: expect.not.stringMatching(/^rgba\(0, 0, 0, 0\)$/),
          });
          const guide = blankSessionGuide(page);
          await guide.locator('[data-guide-page]').first().click();
          const back = guide.getByRole('button', {
            name: '返回新会话',
            exact: true,
          });
          const menu = page.getByRole('button', {
            name: '展开侧边栏',
            exact: true,
          });
          await expectGuideBackButton(page);
          await back.click();
          await menu.waitFor();
          const mobile = page.viewportSize()!;
          await page.setViewportSize({ width: 390, height: 360 });
          try {
            const lastCard = guide.locator('[data-guide-page]').last();
            const empty = await expectShortGuideCard(lastCard, 'empty draft');
            await lastCard.click();
            await back.waitFor();
            await back.click();

            const text = states[2]!.text;
            await editor.fill(text);
            await expect.poll(() => editor.innerText()).toBe(text);
            const filled = await expectShortGuideCard(
              lastCard,
              'multiline draft',
            );
            expect(filled.composer.height).toBeGreaterThan(
              empty.composer.height,
            );
            expect(filled.inputScroll.scrollHeight).toBeGreaterThan(
              filled.inputScroll.clientHeight,
            );
            expect(filled.inputScroll.maxHeight).toBe('96px');
            await lastCard.click();
            await back.waitFor();
            await back.click();
            await clearGuideDraft(editor);

            console.info(
              'A8 390x360 guide geometry',
              JSON.stringify({ empty, filled }),
            );
          } finally {
            await page.setViewportSize(mobile);
          }
        }
        await options.openNative();
      }
    }
    if (artifacts) {
      await writeFile(
        join(artifacts, 'composer-parity.json'),
        JSON.stringify(results, null, 2) + '\n',
      );
      console.info('Draft and native Composer evidence', artifacts);
    }
    for (const { width, theme, state, stock, local } of results) {
      const label = `${width} ${theme} state ${state}`;
      expect(local.viewport, label).toEqual([width, width]);
      expect(stock.bottom, label).toBeCloseTo(30, 0);
      const sameBox = (
        actual: typeof local.cardBox,
        reference: typeof stock.cardBox,
        part: string,
      ) => {
        for (const dimension of [
          'left',
          'top',
          'right',
          'bottom',
          'width',
          'height',
        ] as const)
          expect(
            Math.abs(actual[dimension] - reference[dimension]),
            `${label} ${part} ${dimension}`,
          ).toBeLessThanOrEqual(0.5);
      };
      sameBox(local.cardBox, stock.cardBox, 'card');
      expect(local.cardBox, label).toEqual(stock.cardBox);
      for (const key of ['card', 'groups'] as const)
        expect(local[key], label).toEqual(stock[key]);
      expect(stock.send.style[0], `${label} native accent`).toBe(
        stock.expectedSend,
      );
      for (const key of [
        'input',
        'scroll',
        'row',
        'attach',
        'model',
        'send',
      ] as const) {
        const expected =
          key === 'send'
            ? [local.expectedSend, stock.send.style[1]]
            : stock[key].style;
        expect(local[key].style, `${label} ${key}`).toEqual(expected);
        sameBox(local[key].box, stock[key].box, key);
      }
      if (state === 0) {
        expect(local.placeholder, `${label} draft placeholder`).not.toBeNull();
        expect(stock.placeholder, `${label} native placeholder`).not.toBeNull();
        expect(local.placeholder!.style, label).toEqual(
          stock.placeholder!.style,
        );
        sameBox(local.placeholder!.box, stock.placeholder!.box, 'placeholder');
      }
      expect(local.model.effort, `${label} draft effort`).toMatchObject({
        clipped: false,
        text: 'High',
      });
      expect(stock.model.effort, `${label} native effort`).toMatchObject({
        clipped: false,
        text: 'High',
      });
      sameBox(local.model.effort!.box, stock.model.effort!.box, 'effort');
      expect(local.model.name?.text, label).toBe(stock.model.name?.text);
      sameBox(local.model.name!.box, stock.model.name!.box, 'model name');
      expect(local.scroll.scrollable, label).toBe(state === 2);
      expect(stock.scroll.scrollable, label).toBe(state === 2);
    }
  } finally {
    await page.setViewportSize(viewport);
    await options.setTheme('light');
  }
}

export async function clickSidebarNewSession(button: Locator) {
  await button.scrollIntoViewIfNeeded();
  const heading = button.locator(
    'xpath=ancestor::*[@data-employee-heading][1]',
  );
  await heading.hover();
  const box = (await button.boundingBox())!;
  // Move the pointer with the row's hover affordance in view. Playwright's
  // click checks the target before it moves the pointer after a list scroll.
  await button.page().mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  try {
    await button.click();
  } catch (cause) {
    const hit = await button.evaluate((element) => {
      const card = element.closest('[data-employee-heading]')!;
      const actions = element.closest('[data-employee-actions]')!;
      const { x, y, width, height } = element.getBoundingClientRect();
      const underPointer = document.elementFromPoint(
        x + width / 2,
        y + height / 2,
      );
      return {
        box: { x, y, width, height },
        hovered: card.matches(':hover'),
        opacity: getComputedStyle(actions).opacity,
        pointerEvents: getComputedStyle(actions).pointerEvents,
        hitRole: underPointer?.getAttribute('role'),
        hitLabel: underPointer?.getAttribute('aria-label'),
      };
    });
    throw new Error(
      'Employee new-session button hit test: ' + JSON.stringify(hit),
      { cause },
    );
  }
}

export async function readFirstNewSessionFrame(plus: Locator) {
  const sample = await plus.evaluateHandle((button) => {
    const { promise, resolve } = Promise.withResolvers<{
      drawer: boolean;
      editors: number;
      title: string | null;
      cards: string[];
    }>();
    button.addEventListener(
      'click',
      () =>
        requestAnimationFrame(() => {
          const pending = document.querySelector(
            '[data-allrice-pending-new-session]',
          );
          const visible = (node: Element | null) =>
            !!node?.getClientRects().length &&
            getComputedStyle(node).visibility !== 'hidden' &&
            !node.closest('[inert]');
          resolve({
            drawer: visible(
              document.querySelector('#chat-sidebar[data-mobile-page]'),
            ),
            editors: [
              ...document.querySelectorAll(
                '[data-composer-input][contenteditable="true"]',
              ),
            ].filter(visible).length,
            title: pending?.querySelector('h1')?.textContent ?? null,
            cards: [
              ...(pending?.querySelectorAll('[data-guide-page]') ?? []),
            ].map((node) => node.getAttribute('data-guide-page')!),
          });
        }),
      { once: true, capture: true },
    );
    return { promise };
  });
  try {
    await clickSidebarNewSession(plus);
    return await sample.evaluate(({ promise }) => promise);
  } finally {
    await sample.dispose();
  }
}

export const idleNewSessionBudgetMs =
  process.env.GITHUB_ACTIONS === 'true' ? 300 : 200;

export async function timeIdleNewSessionClick(
  page: Page,
  plus: Locator,
  options: { differentFrom?: string; measureDistribution?: boolean } = {},
) {
  const measurement = await plus.evaluateHandle((button, previousSessionId) => {
    const measured = Promise.withResolvers<number>();
    button.addEventListener(
      'click',
      () => {
        const clickedAt = performance.now();
        const editor = () =>
          document.querySelector<HTMLElement>(
            '[data-conversation-variant="main"] [data-composer-input][contenteditable="true"]',
          );
        const measure = () => {
          const textbox = editor();
          if (!textbox || document.activeElement !== textbox) return;
          if (
            previousSessionId &&
            textbox
              .closest('[data-conversation-session]')
              ?.getAttribute('data-conversation-session') === previousSessionId
          )
            return;
          dispose();
          measured.resolve(performance.now() - clickedAt);
        };
        const observer = new MutationObserver(measure);
        function dispose() {
          observer.disconnect();
          document.removeEventListener('focusin', measure);
          clearTimeout(timeout);
        }
        const timeout = setTimeout(() => {
          dispose();
          const textbox = editor();
          measured.reject(
            Error(
              `Draft did not receive focus (editor=${!!textbox}, focus=${document.activeElement?.tagName}).`,
            ),
          );
        }, 1_000);
        document.addEventListener('focusin', measure);
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
        });
        requestAnimationFrame(measure);
      },
      { once: true, capture: true },
    );
    return { ready: () => measured.promise };
  }, options.differentFrom);
  try {
    await clickSidebarNewSession(plus);
    const elapsed = await measurement.evaluate((value) => value.ready());
    if (!options.measureDistribution)
      expect(elapsed).toBeLessThan(idleNewSessionBudgetMs);
    expect(
      await nativeConversation(page).getByRole('textbox').isEditable(),
    ).toBe(true);
    return elapsed;
  } finally {
    await measurement.dispose();
  }
}

export async function recordFirstPromptComposer(page: Page) {
  const measurement = await page.evaluateHandle(() => {
    const shape = (element: Element | null | undefined) => {
      if (!element?.getClientRects().length) return null;
      const { left, right, top, bottom, width, height } =
        element.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    };
    const visible = (element: Element) =>
      !!element.getClientRects().length &&
      getComputedStyle(element).visibility === 'visible';
    let originalEditor: Element | undefined | null;
    const sample = () => {
      const card = [
        ...document.querySelectorAll(
          '[data-conversation-variant="main"] [data-composer-card]',
        ),
      ].find(visible);
      const editor = card?.querySelector('[data-composer-input]');
      originalEditor ??= editor;
      const row = card?.lastElementChild;
      const scrollport = card?.closest<HTMLElement>(
        '[data-conversation-scroll]',
      );
      const style = scrollport && getComputedStyle(scrollport);
      const border = style
        ? parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)
        : 0;
      return {
        sameEditor: !!editor && editor === originalEditor,
        imitationCount: document.querySelectorAll(
          '[data-allrice-session-draft], [data-allrice-draft-overlay]',
        ).length,
        card: shape(card),
        attach: shape(row?.firstElementChild?.querySelector('button')),
        model: shape(row?.querySelector('[aria-haspopup="menu"]')),
        primary: shape(row?.lastElementChild?.lastElementChild),
        scrollport: scrollport && {
          clientWidth: scrollport.clientWidth,
          gutter: scrollport.offsetWidth - scrollport.clientWidth - border,
          padding: style?.paddingInlineEnd,
          maxWidth: card && getComputedStyle(card).maxInlineSize,
          seatWidth: card?.closest('[data-composer-seat]')?.clientWidth,
        },
      };
    };
    const frames: ReturnType<typeof sample>[] = [];
    let next = 0;
    const tick = () => {
      frames.push(sample());
      next = requestAnimationFrame(tick);
    };
    tick();
    return {
      async finish() {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        cancelAnimationFrame(next);
        return frames;
      },
    };
  });
  return async (name: string, gutter: 'overlay' | 'classic') => {
    try {
      const frames = await measurement.evaluate((value) => value.finish());
      const parent = process.env.ALLRICE_DRAFT_COMPOSER_ARTIFACT_DIR;
      if (parent) {
        const dir = await createBrowserArtifacts(parent);
        await writeFile(
          join(dir, name + '.json'),
          JSON.stringify(frames, null, 2),
        );
      }
      const first = frames[0]!;
      expect(first.card?.height, name).toBeGreaterThan(0);
      expect(first.attach?.height, name).toBe(32);
      expect(first.model?.height, name).toBe(28);
      expect(first.primary?.height, name).toBe(32);
      for (const frame of frames) {
        expect(frame.sameEditor, name).toBe(true);
        expect(frame.imitationCount, name).toBe(0);
        expect(frame.card, name).toMatchObject({
          left: first.card!.left,
          width: first.card!.width,
          bottom: first.card!.bottom,
        });
        expect(frame.attach, name).toEqual(first.attach);
        expect(frame.primary, name).toEqual(first.primary);
        expect(frame.model, name).toEqual(first.model);
        expect(frame.scrollport?.gutter, name).toBe(first.scrollport?.gutter);
      }
      if (gutter === 'classic')
        expect(first.scrollport?.gutter).toBeGreaterThan(0);
      else expect(first.scrollport?.gutter).toBe(0);
      console.info('First prompt composer', {
        name,
        size: first.card,
        gutter: first.scrollport?.gutter,
        frames: frames.length,
        maxDelta: 0,
      });
    } finally {
      await measurement.dispose();
    }
  };
}

export async function recordComposerFrames(page: Page) {
  await page.evaluate(() => {
    window.__newSessionComposerFrames?.();
    const frames: ComposerFrame[] = [];
    let next = 0;
    function sample() {
      const card = document.querySelector('[data-composer-card]');
      const content = card?.closest<HTMLElement>('[data-conversation-content]');
      const { conversationSession, contentPhase } = content?.dataset ?? {};
      const bounds = card?.getBoundingClientRect();
      if (
        card &&
        content &&
        bounds?.height &&
        contentPhase &&
        getComputedStyle(card).visibility === 'visible'
      ) {
        const mark = content.querySelector(
          '[data-slot="conversation.hero.brand.mark"]',
        );
        const stack = card.closest(
          '[data-slot="conversation.composer.bar"]',
        )?.parentElement;
        const brand =
          mark &&
          Array.from(stack?.children ?? []).find((child) =>
            child.contains(mark),
          );
        frames.push({
          sessionId: conversationSession,
          phase: contentPhase,
          bottom: bounds.bottom,
          hasGuide: !!content.querySelector('[data-allrice-guide-scroll]'),
          hasBrandBox: !!brand?.getClientRects().length,
          hasStats: !!content
            .querySelector('[data-composer-stat]')
            ?.getClientRects().length,
        });
      }
      next = requestAnimationFrame(sample);
    }
    sample();
    window.__newSessionComposerFrames = () => {
      cancelAnimationFrame(next);
      return frames;
    };
  });
  return () =>
    page.evaluate(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return window.__newSessionComposerFrames!();
    });
}

export async function verifyComposerFrames(
  frames: ComposerFrame[],
  referenceBottom: number,
  name: string,
) {
  const bottoms = [...new Set(frames.map(({ bottom }) => bottom))];
  expect(bottoms.length).toBeGreaterThan(0);
  expect(
    Math.max(...bottoms.map((value) => Math.abs(value - referenceBottom))),
    JSON.stringify(bottoms),
  ).toBeLessThanOrEqual(1);
  expect(frames.some(({ hasBrandBox }) => hasBrandBox)).toBe(false);
  const parent = process.env.ALLRICE_RUN_GUIDE_ARTIFACTS;
  if (parent) {
    const path = await createBrowserArtifacts(
      join(process.env.HOME!, '..', 'evidence', parent),
    );
    await writeFile(
      join(path, `${name}.json`),
      JSON.stringify({ referenceBottom, frames }, null, 2),
    );
  }
  console.info('Composer geometry', name, {
    referenceBottom,
    bottoms,
    frames: frames.length,
  });
}

export function recordGuidePaints() {
  window.__newSessionGuidePaints?.();
  const paints: GuidePaint[] = [];
  let last = '';
  let frame = 0;
  function sample() {
    const guide = document.querySelector('section[aria-label="新建对话引导"]');
    if (!guide) return;
    const heading = guide.querySelector('h1');
    const sessionId = guide
      .closest('[data-conversation-session]')
      ?.getAttribute('data-conversation-session');
    if (!sessionId) return;
    const paint = {
      sessionId,
      home: Boolean(heading),
      cards: Array.from(guide.querySelectorAll('[data-guide-page]'), (card) =>
        card.getAttribute('data-guide-page')!,
      ),
      subtitle: heading?.nextElementSibling?.textContent ?? '',
      brandAction: Boolean(
        guide
          .querySelector(
            '[data-guide-detail="apps"] button:has([data-guide-illustration="brand"])',
          )
          ?.getClientRects().length,
      ),
    };
    const signature = JSON.stringify(paint);
    if (signature !== last) {
      paints.push(paint);
      last = signature;
    }
  }
  const observer = new MutationObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(sample);
  });
  observer.observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-guide-pages', 'data-conversation-session'],
  });
  frame = requestAnimationFrame(sample);
  window.__newSessionGuidePaints = () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    return paints;
  };
}

export function collectGuidePaints(page: Page, nativeSessionId: string) {
  return page.evaluate(async (sessionId) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    const paints = window.__newSessionGuidePaints!().filter(
      (paint) => paint.sessionId === sessionId,
    );
    return {
      home: paints
        .filter(({ home }) => home)
        .map(({ cards, subtitle }) => ({ cards, subtitle })),
      showedBrandAction: paints.some(({ brandAction }) => brandAction),
    };
  }, nativeSessionId);
}

export function blankSessionGuide(page: Page) {
  return page.getByRole('region', { name: '新建对话引导' });
}

export async function expectGuideDirectoryPending(page: Page) {
  const guide = blankSessionGuide(page);
  await guide.getByRole('heading', { name: /^你好/ }).waitFor();
  expect(await guide.locator('[data-guide-page]').count()).toBe(0);
  expect(
    await guide.getByText(/可以直接写下任务|看一个接近手头工作/).count(),
  ).toBe(0);
}

export async function clearGuideDraft(editor: Locator) {
  // Cleanup uses the test fixture's public input facade so it is independent
  // of the simulated OS shortcuts and the modal's final focus restoration.
  await editor.evaluate(() => window.__a6Observed!.clearDraft());
  await expect.poll(async () => (await editor.innerText()).trim()).toBe('');
}

export async function exerciseGuideDraft(page: Page, editor: Locator) {
  const guide = blankSessionGuide(page);
  const card = guide.getByRole('button', { name: /^使用指南/ });
  await card.waitFor();
  await guide
    .getByRole('heading', { name: '你好，我是产品策划', exact: true })
    .waitFor();
  await guide
    .getByText('看一个接近手头工作的例子，或直接写下任务。', { exact: true })
    .waitFor();
  expect(await page.locator('[data-allrice-hero-name]').count()).toBe(0);
  expect(
    await guide.locator('[data-guide-pages]').getAttribute('data-guide-pages'),
  ).toBe('2');

  const lineEndKey = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';
  await editor.fill('前文后文');
  await editor.press(lineEndKey);
  await editor.press('ArrowLeft');
  await editor.press('ArrowLeft');
  await card.click();
  await expect
    .poll(() =>
      guide
        .getByRole('button', { name: '返回新会话', exact: true })
        .evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  expect(await guide.getByRole('button', { name: /记忆/ }).count()).toBe(0);
  for (const item of ['交付资料', '企业资料', '职业能力', '定时任务'])
    await guide.getByRole('button', { name: new RegExp('^' + item) }).waitFor();

  // Moving the caret without editing after opening the guide must win.
  await editor.focus();
  await editor.press(lineEndKey);
  await editor.press('ArrowLeft');
  await guide.getByRole('button', { name: /^定时任务/ }).click();
  const example = page.getByRole('dialog', { name: '定时任务' });
  await example.getByRole('button', { name: '用这个示例' }).click();
  await example.waitFor({ state: 'hidden' });
  await expect
    .poll(() => editor.innerText())
    .toBe('前文后请每个工作日早上九点提醒我检查当天的日程。文');
  await expect
    .poll(() =>
      editor.evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  await clearGuideDraft(editor);

  await guide.getByRole('button', { name: /^交付资料/ }).click();
  const deliveryExample = page.getByRole('dialog', { name: '交付资料' });
  await deliveryExample.getByRole('button', { name: '打开交付成果' }).click();
  await deliveryExample.waitFor({ state: 'hidden' });
  await guide.getByRole('button', { name: '返回新会话', exact: true }).click();
  const delivery = page.getByRole('tab', { name: /^交付成果/ });
  await delivery.getByRole('button', { name: '关闭', exact: true }).click();
  await delivery.waitFor({ state: 'hidden' });
  const collapse = page.getByRole('button', {
    name: '收起右侧边栏',
    exact: true,
  });
  if (await collapse.isVisible()) await collapse.click();
  await card.waitFor();
}

export async function exerciseScienceGuide(
  page: Page,
  editor: Locator,
  scope: {
    organizationId: string;
    workspaceId: string;
    viewerId: string;
    employeeInstanceId: string;
  },
) {
  const release = materialsSciencePackRelease;
  const entryPoint = '**/api/v1/me/industry-packs?*';
  const guide = blankSessionGuide(page);
  const start = guide.locator('[data-guide-page="industry"]');
  let enabled = true;
  const routeIndustry = (route: Route) =>
    route.fulfill({
      json: {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        viewerId: scope.viewerId,
        packs: enabled
          ? [
              {
                packId: release.packId,
                displayName: release.displayName,
                shortName: release.shortName,
                description: release.description,
                contentVersion: release.contentVersion,
                contractVersion: release.contractVersion,
                releaseDigest: release.releaseDigest,
                memoryTierMiB: release.defaultMemoryTierMiB,
                revision: 1,
                volumeHealth: 'mounted',
                volumes: release.volumes,
                catalog: release.catalog,
                employees: [
                  {
                    instanceId: scope.employeeInstanceId,
                    enabled: true,
                    optedOut: false,
                    bindingRevision: 1,
                    revokedAt: null,
                  },
                ],
                canManage: false,
              },
            ]
          : [],
      },
    });
  const updateCatalog = () =>
    page.evaluate(
      (event) => window.dispatchEvent(new Event(event)),
      industryPackChangedEvent,
    );
  await page.route(entryPoint, routeIndustry);
  await updateCatalog();
  try {
    await start.waitFor();
    await editor.fill('保留原有科研草稿');
    await editor.press(
      process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End',
    );
    await start.click();
    await guide
      .getByRole('heading', { name: '科研专用能力', exact: true })
      .waitFor();
    expect(
      await page.getByRole('dialog').filter({ visible: true }).count(),
    ).toBe(0);
    for (const [title, count] of [
      ['参考数据集与赝势库', release.catalog.datasets.length],
      // MACE and CHGNet share a released weights disk, but their required
      // chem-mlip-cpu environment is still absent from this release.
      ['机器学习势模型', 1],
      ['专用技能', release.catalog.skills.length],
      ['示例任务', release.catalog.examples.length],
    ] as const) {
      await guide
        .getByRole('button', { name: new RegExp(`^${title} ${count} 项`) })
        .waitFor();
      expect(
        await guide
          .getByRole('region', { name: title, exact: true })
          .getByRole('button')
          .count(),
      ).toBe(count);
    }
    const models = guide.getByRole('region', {
      name: '机器学习势模型',
      exact: true,
    });
    await models.getByRole('button', { name: /^MatterSim/ }).waitFor();
    expect(
      await models.getByRole('button', { name: /MACE|CHGNet/ }).count(),
    ).toBe(0);
    const group = '参考数据集与赝势库';
    const dataset = release.catalog.datasets[0]!;
    await guide.getByRole('button', { name: new RegExp(`^${group} `) }).click();
    await guide
      .getByRole('region', { name: group, exact: true })
      .getByRole('button')
      .filter({ hasText: dataset.name })
      .click();
    const preview = page.getByRole('dialog', {
      name: dataset.name,
      exact: true,
    });
    await preview.waitFor();
    expect(await editor.innerText()).toBe('保留原有科研草稿');
    await preview
      .getByRole('button', { name: '引用到对话', exact: true })
      .click();
    await preview.waitFor({ state: 'hidden' });
    await expect
      .poll(() => editor.innerText())
      .toContain(`请参考 ${dataset.name}`);
    expect(await editor.innerText()).toContain('保留原有科研草稿');
    await start.waitFor();
    await clearGuideDraft(editor);
  } finally {
    enabled = false;
    await updateCatalog();
    await start.waitFor({ state: 'hidden' });
    await page.unroute(entryPoint, routeIndustry);
  }
}

async function checkFullHeightGuide(
  page: Page,
  { width, height }: { width: number; height: number },
  detailScreenshot?: string,
) {
  const guide = blankSessionGuide(page);
  const scroll = guide.locator('[data-allrice-guide-scroll]');
  const composer = page.locator('[data-composer-card]');
  const listBack = guide.getByRole('button', {
    name: '返回新会话',
    exact: true,
  });
  const detailName = width === 390 ? '定时任务' : '交付资料';
  const guideCard = guide.getByRole('button', {
    name: new RegExp('^' + detailName),
  });
  const list = await scroll.evaluate((area) => {
    const viewport = area.getBoundingClientRect();
    const cards = Array.from(
      area.querySelectorAll('button:has([data-guide-illustration])'),
    );
    return {
      bottom: viewport.bottom,
      scrollHeight: area.scrollHeight,
      clientHeight: area.clientHeight,
      fitsWidth: area.scrollWidth === area.clientWidth,
      shownCards: cards.filter((card) => {
        const { top, bottom } = card.getBoundingClientRect();
        return top >= viewport.top && bottom <= viewport.bottom;
      }).length,
    };
  });
  const originalComposer = (await composer.boundingBox())!;
  expect(height - originalComposer.y - originalComposer.height).toBeCloseTo(
    30,
    0,
  );
  expect(list.bottom).toBeLessThanOrEqual(originalComposer.y);
  expect(list.fitsWidth).toBe(true);
  if (width === 1440) {
    expect(list.shownCards).toBe(4);
    expect(list.scrollHeight).toBe(list.clientHeight);
  }
  if (width === 390) {
    const firstRow = await guide
      .getByRole('button', { name: /^(交付资料|企业资料)/ })
      .evaluateAll((cards) =>
        cards.map((card) => card.getBoundingClientRect().top),
      );
    expect(firstRow).toHaveLength(2);
    expect(firstRow[0]).toBeCloseTo(firstRow[1]!, 1);
  }

  await guideCard.scrollIntoViewIfNeeded();
  const listTop = await scroll.evaluate((area) => area.scrollTop);
  if (width === 390 && list.scrollHeight > list.clientHeight)
    expect(listTop).toBeGreaterThan(0);
  expect(await composer.boundingBox()).toEqual(originalComposer);
  await guideCard.click();
  const detail = page.getByRole('dialog', { name: detailName });
  const close = detail.getByRole('button', { name: '关闭示例', exact: true });
  await detail.waitFor();
  expect(await composer.boundingBox()).toEqual(originalComposer);
  // Use a long example in the browser fixture to exercise real overflow.
  const scrolled = await detail.evaluate((region) => {
    const sample = region.querySelector('blockquote')!;
    for (let index = 1; index <= 24; index++) {
      const paragraph = document.createElement('p');
      paragraph.textContent = `待办 ${index}：记录讨论结论、整理相关资料并说明下一步由谁负责。`;
      sample.before(paragraph);
    }
    const area = sample.parentElement!.parentElement!;
    const actions = () => ({
      headerTop: region.querySelector('header')!.getBoundingClientRect().top,
      footerTop: region.querySelector('footer')!.getBoundingClientRect().top,
    });
    const before = actions();
    area.scrollTop = area.scrollHeight;
    return {
      top: area.scrollTop,
      fitsWidth: area.scrollWidth === area.clientWidth,
      before,
      after: actions(),
    };
  });
  expect(scrolled.top).toBeGreaterThan(0);
  expect(scrolled.fitsWidth).toBe(true);
  expect(scrolled.after).toEqual(scrolled.before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    width,
  );
  const viewport = (await detail.boundingBox())!;
  const insert = (await detail
    .getByRole('button', { name: '用这个示例' })
    .boundingBox())!;
  expect(insert.y).toBeGreaterThanOrEqual(viewport.y);
  expect(insert.y + insert.height).toBeLessThanOrEqual(
    viewport.y + viewport.height,
  );
  expect(await composer.boundingBox()).toEqual(originalComposer);
  if (detailScreenshot)
    await page.screenshot({ path: detailScreenshot, animations: 'disabled' });
  if (width === 390) await page.keyboard.press('Escape');
  else await close.click();
  await detail.waitFor({ state: 'hidden' });
  await listBack.waitFor();
  expect(await scroll.evaluate((area) => area.scrollTop)).toBe(listTop);
  expect(
    await guideCard.evaluate((card) => card === document.activeElement),
  ).toBe(true);
}

async function checkGuideScrollFade(page: Page, screenshot?: string) {
  const viewport = page.viewportSize()!;
  const previousMotion = await page.evaluate(() =>
    matchMedia('(prefers-reduced-motion: reduce)').matches
      ? ('reduce' as const)
      : ('no-preference' as const),
  );
  try {
    await page.setViewportSize({ ...viewport, height: 620 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const guide = blankSessionGuide(page);
    const scroll = guide.locator('[data-allrice-guide-scroll]');
    const composer = page.locator('[data-composer-card]');
    const back = guide.getByRole('button', { name: '返回新会话', exact: true });
    const before = await composer.boundingBox();
    const backBefore = await back.boundingBox();
    const limit = await scroll.evaluate((area) => {
      if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
      area.scrollTop = 0;
      return area.scrollHeight - area.clientHeight;
    });
    expect(limit).toBeGreaterThan(88);

    const fade = () =>
      scroll.evaluate((area) => {
        const style = getComputedStyle(area);
        return {
          top: parseFloat(style.getPropertyValue('--allrice-guide-fade-top')),
          bottom: parseFloat(
            style.getPropertyValue('--allrice-guide-fade-bottom'),
          ),
          mask: style.maskImage,
        };
      });
    const edge = viewport.width <= 600 ? 32 : 56;
    await expect.poll(fade).toMatchObject({ top: 0, bottom: edge });
    await scroll.evaluate((area) => {
      area.scrollTop = 24;
    });
    await expect
      .poll(async () => {
        const { top } = await fade();
        return top > 0 && top < edge;
      })
      .toBe(true);
    await scroll.evaluate((area, top) => {
      area.scrollTop = top;
    }, limit / 2);
    await expect
      .poll(async () => {
        const current = await fade();
        return (
          current.top > 0 &&
          current.bottom > 0 &&
          current.mask.startsWith('linear-gradient(')
        );
      })
      .toBe(true);
    if (screenshot) await page.screenshot({ path: screenshot });
    await scroll.evaluate((area) => {
      area.scrollTop = area.scrollHeight;
    });
    await expect.poll(fade).toMatchObject({ top: edge, bottom: 0 });
    expect(await composer.boundingBox()).toEqual(before);
    expect(await back.boundingBox()).toEqual(backBefore);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await back.focus();
    await page.keyboard.press('Tab');
    expect(
      await scroll.evaluate(
        (area) => !!area.querySelector('button:focus-visible'),
      ),
    ).toBe(true);
    expect((await fade()).mask).toBe('none');
    await back.focus();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect((await fade()).mask).toBe('none');
  } finally {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: previousMotion });
    await blankSessionGuide(page)
      .locator('[data-allrice-guide-scroll]')
      .evaluate((area) => {
        area.scrollTop = 0;
      });
  }
}

function guideFrame(page: Page) {
  return page.locator('div:has(> [data-shell-bottom])');
}

async function waitForGuideSidebar(page: Page, collapsed: boolean) {
  const mode = collapsed
    ? '[data-sidebar-collapsed="true"]'
    : ':not([data-sidebar-collapsed])';
  await guideFrame(page)
    .and(page.locator(`${mode}:not([data-animating])`))
    .waitFor();
}

async function checkShortHomeBack(page: Page) {
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 360 });
  try {
    await waitForGuideSidebar(page, true);
    const guide = blankSessionGuide(page);
    const area = guide.locator('[data-allrice-guide-scroll]');
    const card = guide.getByRole('button', { name: /^使用指南/ });
    await card.evaluate((node) => {
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      node.focus({ preventScroll: true });
    });
    const originalTop = await area.evaluate((scroll) => scroll.scrollTop);
    expect(originalTop).toBeGreaterThan(0);
    await page.keyboard.press('Enter');
    await guide
      .getByRole('button', { name: '返回新会话', exact: true })
      .waitFor();
    await page.keyboard.press('Escape');
    await card.waitFor();
    expect(await card.evaluate((node) => node === document.activeElement)).toBe(
      true,
    );
    expect(await area.evaluate((scroll) => scroll.scrollTop)).toBe(originalTop);
    const container = (await area.boundingBox())!;
    const restored = (await card.boundingBox())!;
    expect(restored.y).toBeGreaterThanOrEqual(container.y);
    expect(restored.y + restored.height).toBeLessThanOrEqual(
      container.y + container.height,
    );
  } finally {
    await page.setViewportSize(viewport);
    await waitForGuideSidebar(page, false);
  }
}

export async function installGuideBrandMedia(
  page: Page,
  scope: {
    organizationId: string;
    workspaceId: string;
    viewerId: string;
    employeeInstanceId: string;
    threadId: string;
  },
) {
  const {
    organizationId,
    workspaceId,
    viewerId,
    employeeInstanceId,
    threadId,
  } = scope;
  const target = new URL(
    '/api/v1/d-entry/panels/' + employeeInstanceId + '/modules',
    page.url(),
  );
  target.search = new URLSearchParams({ workspaceId, threadId }).toString();
  const installed = await page.request.post(target.toString(), {
    headers: {
      origin: target.origin,
      'x-allrice-organization-id': organizationId,
      'x-allrice-expected-viewer-id': viewerId,
      'x-allrice-workspace-id': workspaceId,
    },
    data: {
      workspaceId,
      instanceId: employeeInstanceId,
      release: brandMediaRelease,
      requestId: randomUUID(),
    },
  });
  expect(installed.status(), await installed.text()).toBe(200);
  // Reenter the workbench foreground after installation in another surface.
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
}

async function readGuideHomeLayout(grid: Locator) {
  return grid.evaluate((row) => {
    const scroll = row.closest('[data-allrice-guide-scroll]')!;
    const composer = row
      .closest('[data-composer-seat]')!
      .querySelector('[data-composer-card]')!;
    const box = (node: Element) => {
      const { x, y, width, height, bottom, right } =
        node.getBoundingClientRect();
      return { x, y, width, height, bottom, right };
    };
    const content = box(row.parentElement!);
    const viewport = box(scroll);
    const apps = row.querySelector('[data-guide-page="apps"]');
    return {
      composer: box(composer),
      card: box(row.querySelector('[data-guide-page="guide"]')!),
      apps: apps ? box(apps) : undefined,
      gridBottom: box(row).bottom,
      contentMiddle: content.y + content.height / 2,
      scrollMiddle: viewport.y + viewport.height / 2,
      fits: scroll.scrollHeight === scroll.clientHeight,
      viewport,
      scrollTop: scroll.scrollTop,
    };
  });
}

function expectGuideHomeLayout(
  layout: Awaited<ReturnType<typeof readGuideHomeLayout>>,
) {
  const { contentMiddle, scrollMiddle, fits, gridBottom, composer } = layout;
  if (fits) expect(contentMiddle).toBeCloseTo(scrollMiddle, 0);
  expect(composer.y - gridBottom).toBeGreaterThanOrEqual(24);
}

async function checkGuideSidebarResize(page: Page, grid: Locator) {
  const frame = guideFrame(page);
  const originalWidth = await frame.evaluate((node) => node.style.width);
  try {
    const before = await frame.evaluate((node) => {
      // Read in the same task as the resize, before AppFrame's deferred layout solve.
      node.style.width = '390px';
      return {
        sidebarTrack: Number.parseFloat(
          getComputedStyle(node).gridTemplateColumns,
        ),
        apps: node
          .querySelector('[data-guide-page="apps"]')!
          .getBoundingClientRect().x,
        composer: node
          .querySelector('[data-composer-card]')!
          .getBoundingClientRect().x,
      };
    });
    await waitForGuideSidebar(page, true);
    await frame.and(page.locator('[data-sidebar-drawer]')).waitFor();
    const collapsedTrack = await frame.evaluate((node) =>
      Number.parseFloat(getComputedStyle(node).gridTemplateColumns),
    );
    const after = await readGuideHomeLayout(grid);
    expect(before.sidebarTrack).toBeGreaterThan(0);
    expect(collapsedTrack).toBe(0);
    expect(before.apps).toBeCloseTo(before.composer, 0);
    expect(after.apps!.x).toBeCloseTo(after.composer.x, 0);
    expect(before.composer - after.apps!.x).toBeCloseTo(
      before.sidebarTrack - collapsedTrack,
      0,
    );
    console.info('A8 guide sidebar resize', {
      before,
      after: { apps: after.apps!.x, composer: after.composer.x },
    });
  } finally {
    await frame.evaluate((node, width) => {
      node.style.width = width;
    }, originalWidth);
    await waitForGuideSidebar(page, false);
  }
}

async function checkThreeCardLayout(
  page: Page,
  grid: Locator,
  screenshot?: string,
) {
  const before = await composerBottom(page);
  // The prepared account has no industry provider. Exercise the production
  // three-card grid with a third card fixture in the live scrollport.
  await grid.evaluate((row) => {
    const third = row
      .querySelector('[data-guide-page="apps"]')!
      .cloneNode(true) as HTMLElement;
    third.dataset.guidePage = 'industry';
    third.querySelector('strong')!.textContent = '行业技能包';
    row.setAttribute('data-guide-pages', '3');
    row.prepend(third);
  });
  try {
    await grid.evaluate((row) => {
      const scroll = row.closest('[data-allrice-guide-scroll]')!;
      scroll.scrollTop = scroll.scrollHeight;
    });
    const geometry = await readGuideHomeLayout(grid);
    expectGuideHomeLayout(geometry);
    expect(geometry.card.y).toBeGreaterThanOrEqual(geometry.viewport.y);
    expect(geometry.card.bottom).toBeLessThanOrEqual(geometry.viewport.bottom);
    expect(geometry.composer.bottom).toBe(before);
    if (page.viewportSize()!.height === 360)
      expect(geometry.scrollTop).toBeGreaterThan(0);
    if (screenshot)
      await page.screenshot({ path: screenshot, animations: 'disabled' });
  } finally {
    await grid.evaluate((row) => {
      row.querySelector('[data-guide-page="industry"]')!.remove();
      row.setAttribute('data-guide-pages', '2');
      row.closest('[data-allrice-guide-scroll]')!.scrollTop = 0;
    });
  }
}

async function checkLandscapeHeroAntiClip(page: Page) {
  const viewport = page.viewportSize()!;
  const header = page.locator('[data-phase="hero"] header[data-window-drag]');
  await header.waitFor({ state: 'hidden' });
  expect(
    await page
      .getByRole('button', { name: '打开右侧边栏', exact: true })
      .count(),
  ).toBe(0);
  expect(await page.locator('[aria-label="工作台入口"]:visible').count()).toBe(
    0,
  );
  try {
    for (const size of [
      { width: 740, height: 360 },
      { width: 667, height: 375 },
    ]) {
      await page.setViewportSize(size);
      await waitForGuideSidebar(page, true);
      const metrics = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>(
          'header[data-window-drag]',
        );
        const heading = document.querySelector<HTMLElement>(
          'section[aria-label="新建对话引导"] h1',
        );
        const scroll = document.querySelector<HTMLElement>(
          '[data-allrice-guide-scroll]',
        );
        const menu = [
          ...document.querySelectorAll<HTMLElement>(
            'button[aria-label="展开侧边栏"]',
          ),
        ].find((node) => node.getClientRects().length);
        const headerRect = header?.getBoundingClientRect();
        const headingRect = heading?.getBoundingClientRect();
        const overflowY = scroll ? getComputedStyle(scroll).overflowY : '';
        const scrollMax = scroll
          ? Math.max(0, scroll.scrollHeight - scroll.clientHeight)
          : 0;
        let scrolledTop = 0;
        let docScrollTop = 0;
        if (scroll && scrollMax > 0) {
          scroll.scrollTop = scrollMax;
          scrolledTop = scroll.scrollTop;
          docScrollTop = document.documentElement.scrollTop;
          scroll.scrollTop = 0;
        }
        return {
          headerHeight: headerRect?.height ?? 0,
          headingTop: headingRect?.top ?? -1,
          hasHeaderMenu: Boolean(menu && header?.contains(menu)),
          menuBottom: menu?.getBoundingClientRect().bottom ?? -1,
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          overflowY,
          scrollMax,
          scrolledTop,
          docScrollTop,
        };
      });
      expect(metrics.headerHeight).toBeGreaterThan(0);
      expect(metrics.hasHeaderMenu).toBe(true);
      expect(metrics.headingTop).toBeGreaterThanOrEqual(metrics.menuBottom);
      expect(metrics.overflowX).toBe(false);
      expect(metrics.overflowY).toBe('auto');
      if (metrics.scrollMax > 0) {
        expect(metrics.scrolledTop).toBeGreaterThan(0);
        expect(metrics.docScrollTop).toBe(0);
      }
      if (
        process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ||
        process.env.ALLRICE_RUN_MOBILE_SCREENSHOTS
      ) {
        const dir = await createBrowserArtifacts();
        console.info('Landscape hero Chromium evidence:', dir);
        await page.screenshot({
          animations: 'disabled',
          path: join(dir, `landscape-hero-${size.width}x${size.height}.png`),
        });
      }
    }
  } finally {
    await page.setViewportSize(viewport);
    await waitForGuideSidebar(page, false);
  }
}

export async function expectGuideBackButton(page: Page) {
  const back = blankSessionGuide(page).getByRole('button', {
    name: '返回新会话',
    exact: true,
  });
  const width = page.viewportSize()!.width;
  const mobile = width < 768;
  const position = await back.evaluate((button) => {
    const header = button.parentElement!;
    const headerBox = header.getBoundingClientRect();
    const headerStyle = getComputedStyle(header);
    const style = getComputedStyle(button);
    const border = getComputedStyle(button, '::before').borderInlineStartWidth;
    const box = button.getBoundingClientRect();
    const content = button.closest('[data-conversation-content]')!;
    const conversation = content.getBoundingClientRect();
    return {
      x: box.x - conversation.x,
      y: box.y,
      centerOffset:
        box.y +
        box.height / 2 -
        (headerBox.y +
          (headerBox.height - parseFloat(headerStyle.borderBlockEndWidth)) / 2),
      height: box.height,
      fontSize: style.fontSize,
      border,
      radius: parseFloat(style.borderStartStartRadius),
      headerPadding: headerStyle.paddingInlineStart,
      headerMinHeight: headerStyle.minBlockSize,
      headerBorder: headerStyle.borderBlockEndWidth,
      icon: button.querySelector('svg')!.getBoundingClientRect().width,
    };
  });
  expect(await back.getAttribute('data-variant')).toBe('outline');
  expect(position).toMatchObject({
    height: 32,
    fontSize: '14px',
    border: '1px',
    headerPadding: mobile ? '16px' : '24px',
    headerMinHeight: '56px',
    headerBorder: '1px',
    icon: 16,
  });
  expect(position.radius).toBeGreaterThanOrEqual(6);
  expect(Math.abs(position.centerOffset)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(position.x - (mobile ? 16 : 24))).toBeLessThanOrEqual(0.5);
  if (mobile) {
    expect(position.y).toBeLessThan(40);
    expect(
      await page
        .getByRole('button', { name: '展开侧边栏', exact: true })
        .count(),
    ).toBe(0);
  }
}

export async function captureNewSessionGuide(
  page: Page,
  browserVersion: string,
  variant: 'single' | 'double' | 'guide' | 'apps' | 'team',
) {
  const guide = blankSessionGuide(page);
  const detail = variant !== 'single' && variant !== 'double';
  if (detail) {
    const detailPage = variant === 'team' ? 'apps' : variant;
    await guide.locator(`[data-guide-detail="${detailPage}"]`).waitFor();
    expect(await guide.locator('img').count()).toBe(0);
    await expect
      .poll(() =>
        guide
          .locator('svg[data-guide-illustration]')
          .evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute('data-guide-illustration')),
          ),
      )
      .toEqual(
        variant === 'guide'
          ? ['files', 'materials', 'skills', 'schedules']
          : variant === 'apps'
            ? ['brand', 'team', 'subagent']
            : ['team', 'subagent'],
      );
  }
  const enabled = process.env.ALLRICE_RUN_GUIDE_ARTIFACTS;
  const parent = process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
  if (variant === 'single') {
    await checkLandscapeHeroAntiClip(page);
  }
  if (variant === 'double') {
    await checkShortHomeBack(page);
    await checkGuideSidebarResize(page, guide.locator('[data-guide-pages]'));
  }
  if (!enabled && !parent && !detail && variant !== 'double') return;
  const artifacts =
    enabled || parent
      ? await createBrowserArtifacts(
          enabled ? join(process.env.HOME!, '..', 'evidence', enabled) : parent,
        )
      : undefined;
  const viewport = page.viewportSize()!;
  const media = await page.evaluate(() => ({
    colorScheme: matchMedia('(prefers-color-scheme: dark)').matches
      ? ('dark' as const)
      : ('light' as const),
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches
      ? ('reduce' as const)
      : ('no-preference' as const),
  }));
  try {
    if (!detail)
      await guide
        .getByText(
          variant === 'single'
            ? '可以直接写下任务，或先了解工作台的入口。'
            : '看一个接近手头工作的例子，或直接写下任务。',
          { exact: true },
        )
        .waitFor();
    const widths =
      variant === 'double' || variant === 'guide'
        ? [1440, 1280, 390]
        : [1440, 390];
    for (const width of widths) {
      const size = {
        width,
        height: width === 1440 ? 900 : width === 1280 ? 720 : 844,
      };
      await page.setViewportSize(size);
      await waitForGuideSidebar(page, width === 390);
      for (const mode of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: mode });
        await page.waitForFunction(
          (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
          mode === 'dark',
        );
        await page.evaluate(() => document.fonts.ready);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        if (detail) {
          await expectGuideBackButton(page);
          const opacity = await guide
            .locator('svg[data-guide-illustration]')
            .evaluateAll((drawings) => {
              const canvas = document.createElement('canvas');
              const painter = canvas.getContext('2d')!;
              return drawings.flatMap((drawing) =>
                Array.from(
                  drawing.querySelectorAll('path, rect, circle'),
                ).flatMap((shape) => {
                  const fill = getComputedStyle(shape).fill;
                  if (fill === 'none') return [];
                  painter.clearRect(0, 0, 1, 1);
                  painter.fillStyle = fill;
                  painter.fillRect(0, 0, 1, 1);
                  return [painter.getImageData(0, 0, 1, 1).data[3]];
                }),
              );
            });
          expect(opacity.length).toBeGreaterThan(0);
          expect(new Set(opacity)).toEqual(new Set([255]));
        }
        if (!detail) {
          const layout = await readGuideHomeLayout(
            guide.locator('[data-guide-pages]'),
          );
          const { card, composer, apps, gridBottom } = layout;
          expectGuideHomeLayout(layout);
          if (artifacts)
            await writeFile(
              join(artifacts, `${variant}-${width}-${mode}.json`),
              JSON.stringify({
                ...size,
                gap: composer.y - gridBottom,
                composerBottom: composer.bottom,
              }),
            );
          if (width === 390 && variant === 'single') {
            expect(card.x).toBeCloseTo(composer.x, 0);
            expect(card.width).toBeCloseTo(composer.width, 0);
          } else if (variant === 'single') {
            expect(card.width).toBeCloseTo((composer.width - 13) / 2, 0);
            expect(card.x + card.width / 2).toBeCloseTo(
              composer.x + composer.width / 2,
              0,
            );
          }
          if (variant === 'double') {
            expect(apps).toBeDefined();
            expect(apps!.y).toBeCloseTo(card.y, 0);
            expect(apps!.x).toBeCloseTo(composer.x, 0);
            expect(card.right).toBeCloseTo(composer.right, 0);
          }
        }
        if (artifacts)
          await page.screenshot({
            path: join(artifacts, variant + '-' + width + '-' + mode + '.png'),
            animations: 'disabled',
          });
        if (variant === 'double') {
          const threeCardHeight = width === 390 ? 360 : size.height;
          if (width === 390)
            await page.setViewportSize({ width, height: threeCardHeight });
          try {
            await checkThreeCardLayout(
              page,
              guide.locator('[data-guide-pages]'),
              artifacts &&
                join(
                  artifacts,
                  `three-card-fixture-${width}x${threeCardHeight}-${mode}.png`,
                ),
            );
          } finally {
            if (width === 390) await page.setViewportSize(size);
          }
        }
        if (variant === 'guide') {
          await checkGuideScrollFade(
            page,
            artifacts && join(artifacts, `guide-${width}-${mode}-fade.png`),
          );
          await checkFullHeightGuide(
            page,
            size,
            artifacts &&
              join(artifacts, `detail-${width}-${mode}-scrolled.png`),
          );
        }
      }
    }
    if (!artifacts) return;
    if (detail)
      await guide
        .getByRole('button', { name: '返回新会话', exact: true })
        .focus();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const drawings = guide
      .getByRole('button')
      .filter({ has: page.locator('[data-guide-illustration]') });
    const usesDuration = (parts: Locator, duration: string) =>
      parts.evaluateAll(
        (groups, duration) =>
          groups.some((group) =>
            getComputedStyle(group)
              .transitionDuration.split(', ')
              .includes(duration),
          ),
        duration,
      );
    if (detail) {
      for (const drawing of await drawings.all()) {
        await page.mouse.move(0, 0);
        const moving = drawing.locator('[data-guide-part]');
        const field = drawing.locator('[data-guide-art-field]');
        const background = () =>
          field.evaluate((node) => getComputedStyle(node).backgroundColor);
        const transforms = () =>
          moving.evaluateAll((nodes) =>
            nodes.map((node) => getComputedStyle(node).transform),
          );
        const resting = await transforms();
        const restingBackground = await background();
        expect(resting.length).toBeGreaterThan(1);
        await drawing.hover();
        await expect.poll(transforms).not.toEqual(resting);
        await expect.poll(background).not.toBe(restingBackground);
        const illustration = await drawing
          .locator('svg[data-guide-illustration]')
          .getAttribute('data-guide-illustration');
        const pluginMotion =
          illustration === 'team' || illustration === 'subagent';
        expect(
          await usesDuration(moving, pluginMotion ? '0.41s' : '0.62s'),
        ).toBe(true);
      }
    }
    const card = detail
      ? drawings.first()
      : guide.locator('[data-guide-page="guide"]');
    const parts = card.locator(detail ? '[data-guide-part]' : 'svg[viewBox] g');
    await card.hover();
    if (!detail) expect(await usesDuration(parts, '0.8s')).toBe(true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (detail)
      expect(
        await card
          .locator('[data-guide-art-field]')
          .evaluate((node) => getComputedStyle(node).transitionDuration),
      ).toBe('0s');
    expect(
      await parts.evaluateAll(
        (groups) =>
          groups.length > 0 &&
          groups.every(
            (group) => getComputedStyle(group).transitionDuration === '0s',
          ),
      ),
    ).toBe(true);
    await page.screenshot({
      path: join(artifacts, variant + '-390-dark-reduced-motion.png'),
      animations: 'disabled',
    });
    console.info(
      'New-session guide Chromium evidence:',
      variant,
      browserVersion,
      artifacts,
    );
  } finally {
    await page.mouse.move(0, 0);
    await page.emulateMedia(media);
    await page.setViewportSize(viewport);
    await waitForGuideSidebar(page, viewport.width === 390);
    await page.waitForFunction(
      () =>
        document.body.hasAttribute('data-ds-dark-theme') ===
        matchMedia('(prefers-color-scheme: dark)').matches,
    );
  }
}
