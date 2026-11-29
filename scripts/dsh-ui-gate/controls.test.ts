import { describe, expect, it } from 'vitest';
import { scanControls } from './controls.mjs';
import { scanCss } from './css.mjs';
import { importsOf, ownSource, sourceFile } from './scope.mjs';
import { newExceptions, unapproved } from '../dsh-ui-style-gate.mjs';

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
    const issues = audit(`
      import style from './view.module.css';
      const a = <div className={style.form + style.box + style['1row'] + style.native}/>;
      const b = [style.nameInput, style['procedureItem'], style.excluded, style.external];
    `);
    expect(issues.map(({ rule }) => rule)).toEqual(Array(4).fill('css-member'));
    expect(issues[0]?.detail).toContain('style.nameInput');
  });

  it('rejects raw values in style objects and in CSS including a token fallback', () => {
    expect(
      audit(`
      const a = <div style={{backgroundColor: 'rgb(8, 8, 8)', fontSize: 14, borderRadius: 'var(--dsw-radius-md)'}} />;
    `).map(({ rule }) => rule),
    ).toEqual(['visual-token', 'visual-token']);
    const diagnostics: string[] = [];
    scanCss(
      `
      .row { background-color: var(--dsw-alias-bg-layer-1, #fff); line-height: 1.4; }
      .row { color: var(--ar-text); font-size: var(--dsw-font-s-14-font-size); outline-color: currentColor; }
      .row { box-shadow: 0 2px 6px #0002; border-radius: 6px; background-color: var(--custom); }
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
    expect(ownSource('apps/web/app/chatflow/4.0/page.tsx')).toBe(true);
    expect(ownSource('apps/web/app/chatflow/dsh-upstream/FileRow.tsx')).toBe(
      false,
    );
    expect(ownSource('apps/web/app/chatflow/panels.browser.test.ts')).toBe(
      false,
    );
  });

  it('uses counted, path-bound allowances and can drop A independently', () => {
    const issue = { file: 'view.tsx', fingerprint: 'first' };
    const elsewhere = { ...issue, file: 'other.tsx' };
    const baseline = {
      exceptions: { 'group-a-pending': { 'view.tsx': ['first'] } },
    };
    expect(unapproved([issue], baseline)).toEqual([]);
    expect(unapproved([issue, issue, elsewhere], baseline)).toEqual([
      issue,
      elsewhere,
    ]);
    expect(unapproved([issue], baseline, false)).toEqual([issue]);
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
});
