import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  importsOf,
  productionGraph,
  sourceFile,
  traceableSource,
  visitNodes,
} from './scope.mjs';
import { collectWorkbenchIssues } from './workbench.mjs';
import { addedWorkbenchDebt } from './workbench-policy.mjs';

const prefix = 'packages/dsh-web-composition/src/';
const entry = prefix + 'employee-vocational-page.tsx';

function inspect(
  files: Record<string, string>,
  upstream: string[] = [],
  roots = [entry],
) {
  const root = mkdtempSync(join(tmpdir(), 'workbench-style-gate-'));
  try {
    for (const [file, source] of Object.entries(files)) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, source);
    }
    return collectWorkbenchIssues(
      root,
      roots,
      { capabilities: [prefix + 'employee-vocational-'] },
      {
        resolveLocal(file: string, specifier: string) {
          const target = normalize(join(dirname(file), specifier));
          return Object.hasOwn(files, target) ? target : undefined;
        },
        isOwned: (file: string) => !upstream.includes(file),
        traceableSource,
        sourceFile,
        importsOf,
        visitNodes,
      },
    ) as { rule: string; file: string; detail: string }[];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('workbench style policy', () => {
  it('scans both released Web kernels and resolves production TSX imports', () => {
    const { roots, graph } = productionGraph(
      fileURLToPath(new URL('../../', import.meta.url)),
    );
    expect(roots).toEqual(
      expect.arrayContaining([
        prefix + 'employee-product-entry.ts',
        prefix + 'employee-account-entry.ts',
      ]),
    );
    expect(
      graph.resolveLocal(
        prefix + 'employee-account-workbench.ts',
        './employee-account-navigation-panels',
      ),
    ).toBe(prefix + 'employee-account-navigation-panels.tsx');
  });

  it('checks CSS keys on the expanded production graph and allows style-free rest props', () => {
    const issues = inspect({
      [entry]: `import { Button } from '@allrice/ui/workbench';
        import s from './page.module.css';
        export function Save({style, className, ...props}) {
          return <Button {...props} className={s.undefinedClass}>保存</Button>;
        }`,
      [prefix + 'page.module.css']: '.action { margin-inline: 8px; }',
    });
    expect(issues.map(({ rule }) => rule)).toEqual(['css-member']);
  });

  it('accepts read-only uses of forwarded props with style keys removed', () => {
    const issues = inspect({
      [entry]: `import { Button } from '@allrice/ui/workbench';
        export function Cancel({style, className, ...props}) {
          const {disabled} = props;
          return <Button {...(props)} disabled={disabled}>取消</Button>;
        }
        export function Close({style, className, ...props}) {
          const copied: typeof props = { ...(props) };
          return <Button {...copied}>关闭</Button>;
        }`,
    });
    expect(issues).toEqual([]);
  });
  it.each([
    ['assign through an API', 'Object.assign(props, {style});'],
    ['assign a style key', 'props.style = style;'],
    ['assign through an alias', 'const alias = props; alias.style = style;'],
    ['assign via rest', '({...(props)} = {style});'],
    ['assign nested rest', '([{control: {...props}}] = [{control: {style}}]);'],
    ['assign during iteration', 'for ({...props} of [{style}]) {}'],
    ['call a member', '(props.beforeRun)();'],
    ['instantiate and call a member', '(props!.beforeRun<string>)();'],
    ['call a tag through a member', '(props.beforeRun)`wait`;'],
  ])('rejects filtered props that %s', (_label, statement) => {
    const issues = inspect({
      [entry]: `import { Button } from '@allrice/ui/workbench';
        export function Action({style, className, ...props}) {
          ${statement}
          return <Button {...props}>继续</Button>;
        }`,
    });
    expect(issues.map(({ rule }) => rule)).toEqual(['ui-control-style']);
  });
  it('accepts the workbench API, semantic styles, and an unchanged upstream shell', () => {
    const native = prefix + 'native-shell.tsx';
    expect(
      inspect(
        {
          [entry]: `import { Button, DialogContent, CapabilityCard } from '@allrice/ui/workbench';
      import { NativeShell } from './native-shell.tsx';
      import styles from './page.module.css';
      export const Page = () => <NativeShell>
        <Button className={styles.action}>保存</Button>
        <DialogContent size="wide" />
        <CapabilityCard title="资料整理" status="unavailable" />
      </NativeShell>;`,
          [prefix + 'page.module.css']: `.action { margin-inline-start: 8px; }
      .page { font: var(--dsw-font-s-14); background: var(--dsw-alias-bg-layer-1); }`,
          [native]: `export function NativeShell({ children }) {
        return <section style={{background: 'red'}}>{children}</section>;
      }`,
        },
        [native],
      ),
    ).toEqual([]);
  });

  it('finds wild dimensions across local aliases, wrappers, JSX factories and CSS Modules', () => {
    const css = prefix + 'page.module.css';
    const issues = inspect({
      [entry]: `import { createElement as make } from 'react';
        import { OpenDialog } from './wrapper.tsx';
        import { Button as Action } from '@allrice/ui/workbench';
        import styles from './page.module.css';
        const fixed = styles.fixed;
        const layout = { minHeight: 27 };
        export const Page = () => <>
          <OpenDialog className={fixed} />
          {make(Action, {style: {...layout, paddingBlock: 2}})}
        </>;`,
      [prefix + 'wrapper.tsx']:
        `import { DialogContent } from '@allrice/ui/workbench';
        const Popup = (props) => <DialogContent {...props} />;
        export { Popup as OpenDialog };`,
      [css]:
        '@media (max-width: 450px) { .fixed { max-inline-size: 418px !important; } }',
    });
    expect(issues.map(({ rule, file }) => [rule, file])).toEqual([
      ['ui-control-style', prefix + 'wrapper.tsx'],
      ['ui-control-size', entry],
      ['ui-control-size', entry],
      ['ui-dialog-size', css],
    ]);
  });

  it('rejects direct third party controls, copied cards and theme overrides', () => {
    const issues = inspect({
      [entry]: `import { Button as Raw } from '@base-ui/react/button';
        import { Tag } from '@deepseek-ai/dsh-client-ui-primitives';
        import './page.module.css';
        export const Page = () => <article>
          <Raw>提交</Raw><Tag tone="warning">警告</Tag>
        </article>;
        export const restyle = (element) => element.style.setProperty('--dsw-alias-bg-base','blue');`,
      [prefix + 'page.module.css']: `
        body { --dsw-alias-bg-layer-1: cyan; }
        .surface { --raw: color-mix(in srgb, var(--dsw-alias-bg-layer-1), #a10); background: var(--raw); }
        .copy { --local-font: 12px; font-size: var(--local-font); }
        .fallback { line-height: var(--dsw-font-s-14-line-height, 2); }
      `,
    });
    expect(issues.map(({ rule }) => rule).sort()).toEqual(
      [
        'ui-capability-card',
        'ui-card-and-surface',
        'ui-card-and-surface',
        'ui-control-owner',
        'ui-shell-style',
        'ui-token-override',
        'ui-token-override',
        'ui-type-role',
        'ui-type-role',
      ].sort(),
    );
  });

  it('checks migrated modules for runtime-sized dialogs and cloned capability list surfaces', () => {
    const issues = inspect({
      [entry]: `import { DialogContent } from '@allrice/ui/workbench';
        import styles from './page.module.css';
        export const Page = ({ size, items }) => <>
          <DialogContent style={{width: size}} />
          {items.map(item => <li className={styles.tile}>{item.name}</li>)}
        </>;`,
      [prefix + 'page.module.css']:
        `.tile { border: 1px solid var(--dsw-alias-border-l2);
        border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }`,
    });
    expect(issues).toEqual([
      expect.objectContaining({ rule: 'ui-capability-card', migrated: true }),
      expect.objectContaining({ rule: 'ui-dialog-size', migrated: true }),
    ]);
  });

  it('checks helpers across the production graph and distinguishes a dialog from its content', () => {
    const helper = 'apps/web/components/capability-detail.tsx';
    const issues = inspect({
      [entry]: `import '../../../apps/web/components/capability-detail.tsx';`,
      [helper]: `import { Button, DialogContent } from '@allrice/ui/workbench';
        import s from './capability-detail.module.css';
        export const Show = () => <DialogContent className={s.dialog}>
          <div className={s.avatar} />
          <Button style={{height: 97}}>保存</Button>
        </DialogContent>;`,
      'apps/web/components/capability-detail.module.css': `
        .dialog .avatar { width: 24px; }
        button { background: var(--dsw-alias-bg-layer-2); }
      `,
    });
    expect(issues.map(({ rule }) => rule).sort()).toEqual([
      'ui-control-size',
      'ui-shell-style',
    ]);
  });

  it('follows CSS compositions, public re-exports and extracted capability cards', () => {
    const helper = 'apps/web/components/capability-shelf.tsx';
    const issues = inspect({
      [entry]: `import {Action} from './actions.ts';
        import {Shelf} from '../../../apps/web/components/capability-shelf.tsx';
        import s from './page.module.css';
        function Row({item}) { return <li className={s.tile}>{item.name}</li>; }
        export const Page = ({items, style}) => <>
          <Action className={s.button} style={{...style}}>保存</Action>
          {items.map(item => <Row item={item} />)}
          <Shelf rows={items} />
        </>;`,
      [prefix + 'actions.ts']:
        "export {Button as Action} from '@allrice/ui/workbench';",
      [prefix + 'page.module.css']: `
        .button { composes: large from './sizes.module.css'; }
        .tile { border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-layer-1); }
      `,
      [prefix + 'sizes.module.css']: '.large { height:97px; }',
      [helper]: `import s from './cards.module.css';
        export const Shelf = ({rows}) => rows.map(row => <article className={s.card}>{row.name}</article>);`,
      'apps/web/components/cards.module.css':
        '.card { border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-layer-1); }',
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: entry,
          rule: 'ui-control-style',
          migrated: true,
        }),
        expect.objectContaining({
          file: entry,
          rule: 'ui-capability-card',
          migrated: true,
        }),
        expect.objectContaining({ file: helper, rule: 'ui-capability-card' }),
        expect.objectContaining({
          file: prefix + 'sizes.module.css',
          rule: 'ui-control-size',
          migrated: true,
        }),
      ]),
    );
    expect(issues).toHaveLength(4);
  });

  it('requires local scope in each selector branch and leaves nested layout outside the dialog rule', () => {
    const issues = inspect({
      [entry]: `import {DialogContent} from '@allrice/ui/workbench';
        import s from './page.module.css';
        export const Popup = () => <DialogContent className={s.dialog} />;`,
      [prefix + 'page.module.css']: `
        .dialog { & > * { width: 24px; } }
        :where(.tile, button) { background:var(--dsw-alias-bg-layer-2); }
        button:not(.tile) { background:var(--dsw-alias-bg-layer-2); }
        .tile :global(button) { background:var(--dsw-alias-bg-layer-2); }
      `,
    });
    expect(issues.map(({ rule }) => rule)).toEqual([
      'ui-shell-style',
      'ui-shell-style',
    ]);
  });

  it('handles nested dialog modifiers while leaving static conditional margins to layout', () => {
    const issues = inspect({
      [entry]: `import { Button, DialogContent } from '@allrice/ui/workbench';
        import s from './page.module.css';
        export const Dialog = ({indented}) => <DialogContent className={s.dialog} data-open>
          <Button style={{...(indented && {marginInlineStart: 8})}}>保存</Button>
        </DialogContent>;`,
      [prefix + 'page.module.css']:
        '.dialog { &[data-open] { width:99px; } & > * { width:24px; } }',
    });
    expect(issues.map(({ rule }) => rule)).toEqual(['ui-dialog-size']);
  });

  it('requires a separate allowance for duplicate findings and disallows moved debt', () => {
    expect(
      addedWorkbenchDebt(
        { 'legacy.tsx': ['a', 'a'], 'new.tsx': ['a'] },
        { 'legacy.tsx': ['a', 'b'] },
      ),
    ).toEqual([
      { file: 'legacy.tsx', key: 'a' },
      { file: 'new.tsx', key: 'a' },
    ]);
    expect(
      addedWorkbenchDebt({ 'legacy.tsx': ['a'] }, { 'legacy.tsx': ['a', 'b'] }),
    ).toEqual([]);
  });

  it('resolves defaults in JSX and refuses unresolved control prop spreads', () => {
    const page = 'apps/web/app/chatflow/4.2/probe/page.jsx';
    const issues = inspect(
      {
        [page]: `import Frame from './frame.jsx';
        import { Button } from '@allrice/ui/workbench';
        export const Page = ({props}) => <><Frame style={{width: 900}} /><Button {...props}/></>;`,
        'apps/web/app/chatflow/4.2/probe/frame.jsx':
          "export {DialogContent as default} from '@allrice/ui/workbench';",
      },
      [],
      [page],
    );
    expect(issues.map(({ rule }) => rule).sort()).toEqual([
      'ui-control-style',
      'ui-dialog-size',
    ]);
  });

  it('checks a capability card that composes its entire surface from another module', () => {
    const issues = inspect({
      [entry]: `import s from './page.module.css';
        export const Page = ({items}) => items.map(it => <li className={s.tile}>{it.name}</li>);`,
      [prefix + 'page.module.css']:
        '.tile { composes: shell from "./shell.module.css"; }',
      [prefix + 'shell.module.css']:
        '.shell { background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); }',
    });
    expect(issues.map(({ rule }) => rule)).toEqual(['ui-capability-card']);
  });
});
