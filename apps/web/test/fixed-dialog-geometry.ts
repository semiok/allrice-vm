import { expect } from 'vitest';

export const classicScrollbarLaunchOptions = {
  ignoreDefaultArgs: ['--hide-scrollbars'],
};

export async function measureFixedDialog(
  dialog: {
    evaluate<R>(
      fn: (node: Element, simulate: boolean) => R,
      simulate: boolean,
    ): Promise<R>;
  },
  { simulateClassicScrollbar = false } = {},
) {
  const { normal, classic } = await dialog.evaluate((node, simulate) => {
    const doc = node.ownerDocument;
    const win = doc.defaultView!;
    const measure = () => {
      const bounds = node.getBoundingClientRect();
      return {
        left: bounds.left,
        top: bounds.top,
        right: win.innerWidth - bounds.right,
        width: bounds.width,
        height: bounds.height,
        viewportWidth: win.innerWidth,
        viewportHeight: win.innerHeight,
      };
    };
    const normal = measure();
    if (!simulate) return { normal };

    // A forced classic scrollbar also reserves space on macOS after scroll lock.
    const style = doc.createElement('style');
    style.textContent =
      'html { overflow-y: scroll !important; } html::-webkit-scrollbar { width: 8px; }';
    doc.head.append(style);
    try {
      return {
        normal,
        classic: {
          gutter: win.innerWidth - doc.documentElement.clientWidth,
          geometry: measure(),
        },
      };
    } finally {
      style.remove();
    }
  }, simulateClassicScrollbar);
  if (simulateClassicScrollbar) {
    expect(classic?.gutter).toBe(8);
    expect(classic?.geometry).toEqual(normal);
    console.info(
      'Workbench dialog with classic scrollbar',
      JSON.stringify(classic),
    );
  }
  return normal;
}
