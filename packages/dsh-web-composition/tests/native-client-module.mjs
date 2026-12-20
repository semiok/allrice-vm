import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

// Consume the published native module-table artifact, without copying its code.
export function nativeClientModule(name, from = import.meta.url) {
  return load(browserEntry(name, createRequire(from)), new Map());
}

function browserEntry(name, require) {
  const manifestPath = require.resolve(`${name}/package.json`);
  const manifest = require(manifestPath);
  const entry = manifest.exports['./client'];
  const specifier =
    typeof entry === 'string' ? entry : (entry?.browser ?? entry?.default);
  if (typeof specifier !== 'string')
    throw new Error(`Missing browser client export: ${name}`);
  return createRequire(manifestPath).resolve(specifier);
}

function load(file, modules) {
  if (modules.has(file)) return modules.get(file);
  let factory;
  runInNewContext(
    readFileSync(file, 'utf8'),
    {
      window: {
        __ModuleLoader__: {
          load: (entry) => {
            factory = entry.factory;
          },
        },
      },
      queueMicrotask: globalThis.queueMicrotask,
      AbortController: globalThis.AbortController,
      AbortSignal: globalThis.AbortSignal,
      console: globalThis.console,
    },
    { filename: file },
  );
  if (!factory)
    throw new Error(`Native client artifact did not register: ${file}`);
  const require = createRequire(file);
  const value = factory((specifier) =>
    /^@deepseek-ai\/dsh-.*\/client$/.test(specifier)
      ? load(
          browserEntry(specifier.slice(0, -'/client'.length), require),
          modules,
        )
      : require(specifier),
  );
  modules.set(file, value);
  return value;
}
