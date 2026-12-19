import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

// Consume the published native module-table artifact, without copying its code.
export function nativeClientModule(name, from = import.meta.url) {
  const modules = new Map();
  return load(createRequire(from).resolve(`${name}/client`), modules);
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
      ? load(require.resolve(specifier), modules)
      : require(specifier),
  );
  modules.set(file, value);
  return value;
}
