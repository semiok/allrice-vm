import { WorkbenchGallery } from './gallery';
import { useState, type ReactNode } from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { QueryProbe } from './query-probe';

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

function NativeGallery() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <WorkbenchGallery />
      <Button onClick={() => setOpen(true)}>原生对话框</Button>
      <Modal open={open} title="原生对话框" onClose={() => setOpen(false)}>
        <Button onClick={() => setOpen(false)}>关闭原生对话框</Button>
      </Modal>
      <QueryProbe />
    </>
  );
}

export function apply(ctx: GalleryHost) {
  ctx.effect(() => {
    const remove = ctx.slots.inject('main', () =>
      ctx.slots.register({ name: 'main', key: id }, () => <NativeGallery />),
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
