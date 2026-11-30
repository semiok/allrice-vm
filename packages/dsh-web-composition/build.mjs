import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';
import {
  readDshControlledPatch,
  readPatchedDshLayout,
} from '../../scripts/verify-dsh-controlled-patches.mjs';

// The fixed rc.2 Web shell supplies these public baseline module-table faces.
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
export * as account from './src/employee-account-workbench.ts';
export * as embed from './src/employee-embed-layout.tsx';`,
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
    const { sidebar, settings, panels, topbar, references, childPane, brand, product, account, embed } = (() => {
      const module = { exports: {} };
      const exports = module.exports;
${js}
      return module.exports;
    })();
    const baseApply = exports.apply;
    exports.apply = (ctx) => {
      baseApply(ctx);
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.allriceEmployeeSidebar = '';
        style.textContent = ${JSON.stringify(css)};
        document.head.append(style);
        return () => style.remove();
      });
      if (!embed.applyEmbedLayout(ctx)) sidebar.apply(ctx);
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
const workspace = fileURLToPath(new URL('../../', import.meta.url));
const { version } = JSON.parse(
  await readFile(
    new URL('../../apps/worker/dsh/upstream.json', import.meta.url),
    'utf8',
  ),
);
const layout = await readPatchedDshLayout(
  workspace,
  await readDshControlledPatch(workspace, version),
);
await mkdir(new URL('./dist/native-layout/lib/', import.meta.url), {
  recursive: true,
});
for (const [path, bytes] of Object.entries(layout))
  await writeFile(
    new URL('./dist/native-layout/' + path, import.meta.url),
    bytes,
  );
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
