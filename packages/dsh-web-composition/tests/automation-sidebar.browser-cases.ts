import type { Page } from 'playwright-core';
import { expect } from 'vitest';

export async function recordAutomationSidebar(page: Page) {
  const witness = await page.evaluateHandle(() => {
    const sidebar = document.querySelector('#chat-sidebar')!;
    const selectors = [
      'button[aria-label="自动化任务"]',
      'button[aria-label="职业技能"]',
      '[role="tree"]',
    ];
    const tops = () =>
      selectors.map(
        (selector) =>
          sidebar.querySelector(selector)?.getBoundingClientRect().top,
      );
    const button = sidebar.querySelector(selectors[0]!)!;
    const buttonSize = () => {
      const { width, height } = button.getBoundingClientRect();
      return { width, height };
    };
    const size = buttonSize();
    const baseline = tops();
    if (baseline.some((top) => top === undefined))
      throw Error('Missing workbench sidebar navigation or employee tree');
    const maxShift = [0, 0, 0];
    let removed = false;
    let missing = false;
    let frames = 0;
    let frame: number;
    const observer = new MutationObserver((records) => {
      removed ||= records.some(({ removedNodes }) =>
        [...removedNodes].some((node) => node.contains(button)),
      );
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const sample = () => {
      frames++;
      const current = buttonSize();
      missing ||=
        !sidebar.isConnected ||
        sidebar.querySelector(selectors[0]!) !== button ||
        getComputedStyle(button).visibility !== 'visible' ||
        current.width !== size.width ||
        current.height !== size.height;
      tops().forEach((top, index) => {
        if (top === undefined) missing = true;
        else
          maxShift[index] = Math.max(
            maxShift[index]!,
            Math.abs(top - baseline[index]!),
          );
      });
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      return { frames, removed, missing, maxShift };
    };
  });
  return async () => {
    try {
      const { frames, ...result } = await witness.evaluate((stop) => stop());
      expect(frames).toBeGreaterThan(1);
      expect(result).toEqual({
        removed: false,
        missing: false,
        maxShift: [0, 0, 0],
      });
    } finally {
      await witness.dispose();
    }
  };
}
