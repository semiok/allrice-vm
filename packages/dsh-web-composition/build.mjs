import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

// The installed Web shell supplies these public baseline module-table faces.
// Requiring them shares the native atoms/CSS and avoids another Shiki/KaTeX copy.
const baselineExternals = [
  'react',
  'react-dom',
  'react/jsx-runtime',
  '@deepseek-ai/dsh-client-ui-primitives',
  'zod',
];
// All contributions share one CSS Modules renaming graph. Independent minified
// builds can assign the same short class to unrelated components in this page.
const result = await build({
  stdin: {
    contents: `export * as sidebar from './src/employee-sidebar.tsx';
export * as settings from './src/employee-settings.tsx';
export * as panels from './src/employee-panels.tsx';
export * as topbar from './src/employee-topbar.tsx';
export * as references from './src/employee-panel-references.tsx';
export * as childPane from './src/child-pane.cjs';
export * as brand from './src/employee-brand.tsx';
export * as product from './src/employee-product-owner.ts';
export * as account from './src/employee-account-workbench.ts';`,
    resolveDir: new URL('.', import.meta.url).pathname,
    sourcefile: 'allrice-employee-contributions.ts',
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  minify: true,
  platform: 'browser',
  jsx: 'automatic',
  outdir: new URL('./dist/', import.meta.url).pathname,
  external: baselineExternals,
  metafile: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: {
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.ttf': 'dataurl',
    '.svg': 'dataurl',
  },
});
const js = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text;
const css = result.outputFiles.find((file) => file.path.endsWith('.css'))?.text;
if (!js || !css) throw new Error('Employee contributions bundle missing');
if (
  Object.keys(result.metafile.inputs).some((path) =>
    /\/(?:@shikijs\/|shiki\/|katex\/)|\.(?:woff2?|ttf)$/.test(path),
  )
)
  throw new Error('Native shared markdown/font code was bundled');
const source = await readFile(
  new URL('./src/client.cjs', import.meta.url),
  'utf8',
);
const manifest = JSON.parse(
  await readFile(new URL('./package.json', import.meta.url), 'utf8'),
);
const artifact = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(manifest.name)},
  factory: (require) => {
    const exports = {};
${source}
    const { sidebar, settings, panels, topbar, references, childPane, brand, product, account } = (() => {
      const module = { exports: {} };
      const exports = module.exports;
${js}
      return module.exports;
    })();
    const baseApply = exports.apply;
    exports.inject = [...exports.inject, 'configForms'];
    exports.apply = (ctx) => {
      baseApply(ctx);
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.allriceEmployeeSidebar = '';
        const css = ${JSON.stringify(css)};
        if (
          typeof CSSStyleSheet !== 'function' ||
          typeof CSSStyleSheet.prototype.replaceSync !== 'function' ||
          !('adoptedStyleSheets' in document)
        ) {
          style.textContent = css;
          document.head.append(style);
          return () => style.remove();
        }
        // Native plugin styles can arrive after this contribution. Keep the
        // composed rules after those sheets without changing their specificity.
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        document.head.append(style);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        return () => {
          document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
            (current) => current !== sheet,
          );
          style.remove();
        };
      });
      sidebar.apply(ctx);
      brand.apply(ctx);
      references.apply(ctx);
      const workbench = account.installEmployeeAccountWorkbench(ctx) ||
        product.installEmployeeProductOwner(ctx);
      settings.apply(ctx, {
        workbench,
        notifications: false,
        renderLauncher: sidebar.AllRiceSettingsLauncher,
      });
      panels.apply(ctx);
      topbar.apply(ctx);
      ctx.inject(['sidebarRight', 'sessions'], (scope) => {
        childPane.registerChildPane(scope, require('react'));
      });
      // Join the native settings read during plugin boot so Chat paints with
      // the accepted Host preference on its first render.
      const settingsMirror = ctx.configForms.describe();
      // The native mirror returns to idle after an unsuccessful first read.
      return settingsMirror.ensure().then(() => {
        if (settingsMirror.getSnapshot().status === 'idle') return settingsMirror.ensure();
      });
    };
    exports.ChatSidebarFrame = sidebar.ChatSidebarFrame;
    exports.EmployeeSidebarView = sidebar.EmployeeSidebarView;
    exports.SidebarSettingsTrigger = sidebar.SidebarSettingsTrigger;
    exports.bindEmployeeSidebar = sidebar.bindEmployeeSidebar;
    exports.bindEmployeeAccountWorkbench = account.bindEmployeeAccountWorkbench;
    exports.bindEmployeeSettings = settings.bindEmployeeSettings;
    exports.bindEmployeePanels = panels.bindEmployeePanels;
    exports.bindEmployeePluginCarrier = product.bindEmployeePluginCarrier;
    exports.EmployeePluginUnavailableError = product.EmployeePluginUnavailableError;
    exports.bindEmployeePanelsData = panels.bindEmployeePanelsData;
    exports.bindEmployeePanelsHttp = panels.bindEmployeePanelsHttp;
    exports.createEmployeePanelsHttpResolver = panels.createEmployeePanelsHttpResolver;
    exports.readEmployeePanelsWriteReceipt = panels.readEmployeePanelsWriteReceipt;
    exports.EmployeePanelsWriteUnknownError = panels.EmployeePanelsWriteUnknownError;
    exports.createEmployeePanelsDataPort = panels.createEmployeePanelsDataPort;
    exports.createEmployeePanelDataClient = panels.createEmployeePanelDataClient;
    exports.uploadPersonalDeliverable = panels.uploadPersonalDeliverable;
    exports.EmployeeClientNavigation = sidebar.EmployeeClientNavigation;
    return exports;
  },
});
`;
await mkdir(new URL('./dist/', import.meta.url), { recursive: true });
await writeFile(new URL('./dist/client.js', import.meta.url), artifact);
await writeFile(
  new URL('./dist/build-inputs.json', import.meta.url),
  JSON.stringify(result.metafile, null, 2),
);
await writeFile(
  new URL('./dist/build-stats.json', import.meta.url),
  JSON.stringify(
    {
      artifactBytes: Buffer.byteLength(artifact),
      contributionJavaScriptBytes: Buffer.byteLength(js),
      contributionCssBytes: Buffer.byteLength(css),
      cssModules: 'single shared compilation',
      compression: 'none',
    },
    null,
    2,
  ),
);
