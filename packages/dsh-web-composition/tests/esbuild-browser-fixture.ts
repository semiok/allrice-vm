import { createRequire } from 'node:module';
import {
  build as esbuild,
  type BuildOptions,
  type BuildResult,
  type Plugin,
} from 'esbuild';
import { dshClientSourceAliases } from '../../../apps/web/dsh-client-source-entries.mjs';

const fromWeb = createRequire(
  new URL('../../../apps/web/package.json', import.meta.url),
);
const sources = new Map(
  Object.entries(dshClientSourceAliases).map(([name, entry]) => [
    name,
    fromWeb.resolve(entry),
  ]),
);
const dshReactSources: Plugin = {
  name: 'dsh-react-sources',
  setup(builder) {
    builder.onResolve(
      { filter: /^@deepseek-ai\/dsh-client-ui-/ },
      (imported) => {
        const path = sources.get(imported.path);
        if (path) return { path };
      },
    );
  },
};

export function build<const Options extends BuildOptions>(
  options: Options,
): Promise<BuildResult<Options>>;
export function build(options: BuildOptions) {
  if (options.platform && options.platform !== 'browser')
    return esbuild(options);
  return esbuild({
    ...options,
    plugins: [...(options.plugins ?? []), dshReactSources],
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      ...options.loader,
    },
  });
}
