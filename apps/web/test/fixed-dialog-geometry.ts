import type { Locator } from '../../worker/node_modules/playwright-core/index.js';

export function measureFixedDialog(dialog: Locator) {
  return dialog.evaluate((node) => {
    // Measure the gutter without inheriting a containing block from the portal.
    const doc = node.ownerDocument;
    const probe = doc.createElement('div');
    probe.style.cssText = 'position: fixed; inset: 0; visibility: hidden';
    doc.documentElement.append(probe);
    const frame = probe.getBoundingClientRect();
    const bounds = node.getBoundingClientRect();
    probe.remove();
    return {
      left: bounds.left - frame.left,
      top: bounds.top - frame.top,
      right: frame.right - bounds.right,
      width: bounds.width,
      height: bounds.height,
      viewportWidth: frame.width,
      viewportHeight: frame.height,
    };
  });
}
