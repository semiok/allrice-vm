import { WorkbenchGallery } from './gallery';
import type { ReactNode } from 'react';

type Theme = 'light' | 'dark';

interface GalleryHost {
  slots: {
    inject(name: string, register: () => () => void): () => void;
    register(
      slot: { name: string; key: string },
      render: () => ReactNode,
    ): () => void;
  };
  layout: { selectPanel(key: string): void };
  theme: { setTheme(mode: Theme): void };
  effect(register: () => () => void): void;
}

export const inject = ['slots', 'layout', 'theme'];
const id = 'allrice-workbench-gallery';

export function apply(ctx: GalleryHost) {
  ctx.effect(() => {
    const remove = ctx.slots.inject('main', () =>
      ctx.slots.register({ name: 'main', key: id }, () => <WorkbenchGallery />),
    );
    const harness = {
      open: () => ctx.layout.selectPanel(id),
      theme: (mode: Theme) => ctx.theme.setTheme(mode),
    };
    Object.assign(window, { __workbenchGallery: harness });
    return () => {
      remove();
      Reflect.deleteProperty(window, '__workbenchGallery');
    };
  });
}
