import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scanControls } from './controls.mjs';
import { createVisualTracker, scanCss } from './css.mjs';
import {
  createResolver,
  importsOf,
  ownedSource,
  sourceFile,
} from './scope.mjs';
import {
  nativeVisualTokens,
  newExceptions,
  unapproved,
} from '../dsh-ui-style-gate.mjs';

const css = scanCss(String.raw`
.form, .box:hover, :local(.native) :global(.excluded), .\31 row {
  composes: imported from './palette.module.css';
}
:global .external { color: var(--dsw-alias-label-secondary); }
`);
const audit = (input: string) => {
  const result: { rule: string; identity: unknown; detail: string }[] = [];
  scanControls(
    sourceFile('example.tsx', input),
    () => css,
    (rule: string, identity: unknown, _line: number, detail: string) => {
      result.push({ rule, identity, detail });
    },
  );
  return result;
};

describe('DSH UI gate', () => {
  it('checks all four visible HTML controls and literal element factories', () => {
    const issues = audit(`
      import { createElement as element } from 'react';
      const a = <><button/><input/><select /><textarea/></>;
      const b = element('select', {});
      const c = React.createElement('button', null, 'OK');
      const d = jsx('textarea', {});
    `);
    expect(issues.map(({ rule }) => rule)).toEqual(
      Array(7).fill('raw-control'),
    );
  });

  it('accepts the light disabled label token from the pinned DSH palette only', () => {
    const palette = readFileSync(
      new URL(
        '../../apps/web/app/dsh-upstream/design-platform.css',
        import.meta.url,
      ),
      'utf8',
    );
    const inspect = (source: string) => {
      const issues: string[] = [];
      const tracker = createVisualTracker(nativeVisualTokens());
      scanCss(
        source,
        (_rule, _identity, _line, detail: string) => {
          issues.push(detail);
        },
        tracker,
      );
      scanCss(
        '.label { color: var(--dsw-static-neutral-bluish-200); }',
        undefined,
        tracker,
      );
      tracker.finish();
      return issues;
    };

    expect(inspect(palette)).toEqual([]);
    expect(
      inspect(palette.replace('rgb(225, 229, 238)', 'rgb(224, 229, 238)')),
    ).toContain('--dsw-static-neutral-bluish-200: rgb(224, 229, 238)');
  });

  it('recognizes native and shared components and permits hidden inputs', () => {
    expect(
      audit(`
      import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives';
      const a = <><Button variant="outline" /><Input />
        <DshTextarea /><SelectField /><input type="file" hidden />
        <input type="hidden" /><aside style={{color: 'var(--ar-text)'}} />
      </>;
    `),
    ).toEqual([]);
    expect(audit('<input type="file" hidden={false} />')).toHaveLength(1);
    expect(audit('<input type="radio" hidden={maybe} />')).toHaveLength(1);
  });

  it('resolves local and escaped CSS keys, excludes global names, and sees missing keys', () => {
    expect([...css.classes].sort()).toEqual(['1row', 'box', 'form', 'native']);
    expect(css.imports).toEqual(['./palette.module.css']);
    expect(
      scanCss(
        `@import url(more.css); @import"./quoted.css" layer(layout); @import /* note */ url(./other.css);`,
      ).imports,
    ).toEqual(['more.css', './quoted.css', './other.css']);
    const issues = audit(`
      import style from './view.module.css';
      const a = <div className={style.form + style.box + style['1row'] + style.native}/>;
      const b = [style.nameInput, style['procedureItem'], style.excluded, style.external];
      const key = 'wrongClass' as const; const c = style[key];
    `);
    expect(issues.map(({ rule }) => rule)).toEqual(Array(5).fill('css-member'));
    expect(issues[0]?.detail).toContain('style.nameInput');
    expect(
      audit(`
      import style from './view.module.css';
      const {form, ['procedureItem']: procedure} = style;
    `).map(({ detail }) => detail),
    ).toEqual([
      "['procedureItem']: procedure is absent from ./view.module.css",
    ]);
  });

  it('rejects raw values in style objects and in CSS including a token fallback', () => {
    expect(
      audit(`
      const a = <div style={{backgroundColor: 'rgb(8, 8, 8)', ['fontSize']: 14, font: '20px Arial', borderRadius: 'var(--dsw-radius-md)'}} />;
    `).map(({ rule }) => rule),
    ).toEqual(['visual-token', 'visual-token', 'visual-token']);
    const diagnostics: string[] = [];
    scanCss(
      `
      .row { background-color: var(--dsw-alias-bg-layer-1, #fff); line-height: 1.4; }
      .row { color: var(--ar-text); font-size: var(--dsw-font-s-14-font-size); outline-color: currentColor; }
      .row { box-shadow: 0 2px 6px #0002; border-radius: 6px; background-color: var(--custom); }
      .row { Color: #123456; }
    `,
      (_rule: string, _identity: unknown, _line: number, detail: string) =>
        diagnostics.push(detail),
    );
    expect(diagnostics).toEqual([
      'background-color: var(--dsw-alias-bg-layer-1, #fff)',
      'line-height: 1.4',
      'box-shadow: 0 2px 6px #0002',
      'border-radius: 6px',
      'background-color: var(--custom)',
      'Color: #123456',
    ]);
  });

  it('follows local const styles, including direct JSX spreads and conditional values', () => {
    expect(
      audit(`
      const ink = '#aabbcc';
      const foreground = { color: ink };
      const palette = { normal: 'var(--ar-text)', alert: 'rebeccapurple' } as const;
      const style = { ...foreground, fontSize: 17, borderColor: working ? palette.normal : palette.alert };
      const view = <div style={style}/>;
    `).map(({ detail }) => detail),
    ).toEqual([
      'color: #aabbcc',
      'font-size: 17',
      'border-color: rebeccapurple',
    ]);
    expect(
      audit(`
      const color = 'red';
      function View(color: string) { return <div style={{ color }} /> }
      function Native() { const color = 'var(--ar-text)'; return <div style={{ color }} /> }
    `),
    ).toEqual([]);
    expect(
      audit(`
      const a = { ...b }; const b = { ...a };
      const view = <div style={a} />;
    `),
    ).toEqual([]);
  });

  it('checks static factory tags and props spread onto JSX or passed to a factory', () => {
    const issues = audit(`
      import { createElement } from 'react';
      const Tag = 'button' as const;
      const data = { style: { color: '#123456' } };
      const a = createElement(Tag, {});
      const alias = <Tag>OK</Tag>;
      const b = <div {...data} />;
      const c = createElement('aside', { style: { fontSize: 17 } });
    `);
    expect(issues.map(({ detail }) => detail)).toEqual([
      '<button> needs a DSH primitive or a reviewed styled exception',
      '<button> needs a DSH primitive or a reviewed styled exception',
      'color: #123456',
      'font-size: 17',
    ]);
  });

  it('checks JSX member tags and CSS Modules aliases without guessing at shadowed names', () => {
    expect(
      audit(`
      import styles from './view.module.css';
      import * as Native from '@deepseek-ai/dsh-client-ui-primitives';
      const css = styles;
      const edge = { style: css } as const;
      const names = { Submit: 'button' as const };
      const view = <names.Submit className={edge.style.nameInput} />;
      const good = <Native.Button className={css.form} />;
      function separate(styles: Record<string, string>) {
        const css = styles;
        return <Native.Button className={css.localOnly} />;
      }
    `).map(({ detail }) => detail),
    ).toEqual([
      '<button> needs a DSH primitive or a reviewed styled exception',
      'edge.style.nameInput is absent from ./view.module.css',
    ]);
  });

  it('uses the final static object property and preserves viable conditional alternatives', () => {
    expect(
      audit(`
      import styles from './view.module.css';
      import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
      const defaults = { Submit: 'button' as const, classes: styles };
      const kit = { ...defaults, Submit: Button, classes: { nameInput: '' } };
      const order = { Submit: 'button' as const, ...{Submit: Button} };
      const submitKey = 'Submit' as const;
      const computed = { ...defaults, [submitKey]: Button };
      const replaced = { ...{ style: {color: 'red'} }, style: { color: 'var(--ar-text)' } };
      const view = <><kit.Submit className={kit.classes.nameInput} /><order.Submit {...replaced}/><computed.Submit /></>;
    `),
    ).toEqual([]);
    expect(
      audit(`
      const extra = enabled ? { Submit: 'input' as const } : {};
      const kit = { Submit: 'button' as const, ...extra };
      const view = <kit.Submit />;
    `).map(({ detail }) => detail),
    ).toEqual([
      '<button> needs a DSH primitive or a reviewed styled exception',
      '<input> needs a DSH primitive or a reviewed styled exception',
    ]);
  });

  it('checks only the effective JSX style attribute for known overrides', () => {
    expect(
      audit(
        `<div {...{style: {color: 'red'}}} style={{color: 'var(--ar-text)'}} />`,
      ),
    ).toEqual([]);
    expect(
      audit(
        `<div style={{color: 'red'}} {...{style: {color: 'var(--ar-text)'}}} />`,
      ),
    ).toEqual([]);
    expect(
      audit(
        `const override = enabled ? {style: {color: 'var(--ar-text)'}} : {}; const div = <div style={{color: 'red'}} {...override} />`,
      ).map(({ detail }) => detail),
    ).toEqual(['color: red']);
    expect(
      audit(`
        const options = enabled ? { override: { style: {color: 'var(--ar-text)'} } } : {};
        const div = <div style={{color: 'red'}} {...options.override} />;
      `).map(({ detail }) => detail),
    ).toEqual(['color: red']);
  });

  it('rejects a raw value passed through custom token chains across files and JSX', () => {
    const tracker = createVisualTracker();
    const diagnostics: string[] = [];
    const report = (
      _rule: string,
      _identity: unknown,
      _line: number,
      detail: string,
    ) => diagnostics.push(detail);
    scanCss(
      `
      .row {
        --ar-row-ink: #a00;
        --ar-row-tone: var(--ar-row-ink);
        --ar-row-trim: var(--dsw-radius-sm);
        --ar-row-width: 185px;
        inline-size: var(--ar-row-width);
      }
    `,
      report,
      tracker,
    );
    scanControls(
      sourceFile(
        'face.tsx',
        `
      const node = <div style={{color:'var(--ar-row-tone)',
        borderRadius:'var(--ar-row-trim)', '--ar-TestType': '16px Arial',
      }} />;
    `,
      ),
      () => css,
      report,
      { tracker },
    );
    scanCss('.row {font: var(--ar-TestType)}', report, tracker);
    tracker.finish();
    expect(diagnostics.sort()).toEqual([
      '--ar-TestType: 16px Arial',
      '--ar-row-ink: #a00',
    ]);
  });

  it('rejects misspelled theme tokens directly or behind an authored alias', () => {
    const tracker = createVisualTracker(new Set(['--dsw-alias-bg-layer-1']));
    const diagnostics: string[] = [];
    scanCss(
      `
      :root { --ar-good: var(--dsw-alias-bg-layer-1); --ar-bad: var(--dsw-alias-bg-l1); }
      .good { background: var(--ar-good); }
      .typo { background: var(--dsw-alias-bg-l1); }
      .alias { background: var(--ar-bad); }
      `,
      (_rule: string, _identity: unknown, _line: number, detail: string) =>
        diagnostics.push(detail),
      tracker,
    );
    tracker.finish();
    expect(diagnostics).toEqual([
      'background: var(--dsw-alias-bg-l1) uses undefined token --dsw-alias-bg-l1',
      '--ar-bad: var(--dsw-alias-bg-l1) uses undefined token --dsw-alias-bg-l1',
    ]);
  });

  it('reads the locked runtime font settings and CSS font deltas', () => {
    const tracker = createVisualTracker(nativeVisualTokens());
    const diagnostics: string[] = [];
    scanCss(
      `
      .content { font-size: var(--dsh-content-font-size); }
      .code { font-size: var(--dsh-code-font-size); }
      .secondary { font-size: var(--dsh-content-font-size-secondary); }
      .heading { font-size: calc(var(--dsw-font-l-20-font-size) + var(--dsh-content-font-delta)); }
      .typo { font-size: var(--dsh-content-font-size-delta); }
      `,
      (_rule: string, _identity: unknown, _line: number, detail: string) =>
        diagnostics.push(detail),
      tracker,
    );
    tracker.finish();
    expect(diagnostics).toEqual([
      'font-size: var(--dsh-content-font-size-delta)',
    ]);
  });

  it('checks the owned CSS members used by a synchronized upstream component', () => {
    const diagnostics: string[] = [];
    scanControls(
      sourceFile(
        'Copied.tsx',
        `
      import host from '../../file-row.module.css';
      import upstream from './FileRow.module.css';
      const node = <button className={upstream.core + host.form + host.missing} />;
    `,
      ),
      (specifier: string) => (specifier.startsWith('../') ? css : undefined),
      (rule: string, _identity: unknown, _line: number, detail: string) =>
        diagnostics.push(rule + ' ' + detail),
      { cssOnly: true },
    );
    expect(diagnostics).toEqual([
      'css-member host.missing is absent from ../../file-row.module.css',
    ]);
  });

  it('includes static and lazy code imports and excludes synchronized or test source', () => {
    expect([
      ...importsOf(
        sourceFile(
          'entry.tsx',
          `
      import './wrapper'; import type { Props } from './types';
      export { View } from './export'; const lazy = () => import('./delayed');
      const styles = require('./view.module.css');
    `,
        ),
      ),
    ]).toEqual(['./wrapper', './export', './delayed', './view.module.css']);
    expect(
      createResolver(process.cwd())(
        'apps/web/app/layout.tsx',
        '@allrice/ui/tokens.css',
      ),
    ).toBe('packages/ui/src/tokens.css');
    expect(
      createResolver(process.cwd())(
        'apps/web/app/chatflow/reference-prepare-status.module.css',
        'workbench-files-panel.module.css',
      ),
    ).toBe('apps/web/app/chatflow/workbench-files-panel.module.css');
    const ownSource = ownedSource(process.cwd());
    expect(ownSource('apps/web/app/chatflow/4.0/page.tsx')).toBe(true);
    expect(ownSource('apps/web/app/chatflow/dsh-upstream/Dialog.tsx')).toBe(
      true,
    );
    expect(
      ownSource('apps/web/app/chatflow/dsh-upstream/Dialog.module.css'),
    ).toBe(true);
    expect(
      ownSource('apps/web/app/chatflow/dsh-upstream/files/FileRow.tsx'),
    ).toBe(false);
    expect(ownSource('apps/web/app/chatflow/panels.browser.test.ts')).toBe(
      false,
    );
  });

  it('uses counted, path-bound allowances and rejects an issue after removal', () => {
    const issue = { file: 'view.tsx', fingerprint: 'first' };
    const elsewhere = { ...issue, file: 'other.tsx' };
    const baseline = {
      exceptions: { 'styled-controls': { 'view.tsx': ['first'] } },
    };
    expect(unapproved([issue], baseline)).toEqual([]);
    expect(unapproved([issue, issue, elsewhere], baseline)).toEqual([
      issue,
      elsewhere,
    ]);
    expect(unapproved([issue], { exceptions: {} })).toEqual([issue]);
    expect(newExceptions(baseline, { exceptions: {} })).toHaveLength(1);
    expect(newExceptions({ exceptions: {} }, baseline)).toEqual([]);
    expect(
      audit('function A() { return <aside><button>OK</button></aside> }')[0]
        ?.identity,
    ).not.toEqual(
      audit('function A() { return <main><button>OK</button></main> }')[0]
        ?.identity,
    );
  });

  it('requires an existing exception to stay in its branch and on its JSX consumer', () => {
    const branch = (expression: string) =>
      audit(`const View = () => <main>{${expression}}</main>`)[0]?.identity;
    const original = branch('ready ? <button>OK</button> : null');
    expect(branch('ready ? null : <button>OK</button>')).not.toEqual(original);
    expect(branch('ready ?\n<button>OK</button>\n: null')).toEqual(original);
    const foreground = (markup: string) =>
      audit(`const style = { color: '#123456' }; const view = ${markup}`)[0]
        ?.identity;
    expect(foreground('<main><aside style={style}/></main>')).not.toEqual(
      foreground('<main><section style={style}/></main>'),
    );
    const slot = (name: string) =>
      audit(
        `ctx.slots.inject('${name}', () => React.createElement('div', { style: { fontSize: 12 } }));`,
      )[0]?.identity;
    expect(slot('conversation.composer')).not.toEqual(
      slot('sidebar.right.pane.tab.title'),
    );
  });
});
