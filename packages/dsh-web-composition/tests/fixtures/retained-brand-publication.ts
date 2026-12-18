import { dirname } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { Plugin } from 'esbuild';

/** Exercise the retained implementation in fixtures that still test it. */
export const retainedBrandPublication: Plugin = {
  name: 'retained-brand-fixture',
  setup(plugin) {
    plugin.onLoad(
      { filter: /brand-media-module\.(ts|js)$/ },
      async ({ path }) => {
        const source = await readFile(path, 'utf8');
        const pattern =
          /export const brandMediaPluginPublished(?:: boolean)? = false;/u;
        if (!pattern.test(source))
          throw Error('Missing the offline application policy');
        return {
          contents: source.replace(
            pattern,
            'export const brandMediaPluginPublished = true;',
          ),
          loader: path.endsWith('.ts') ? 'ts' : 'js',
          resolveDir: dirname(path),
        };
      },
    );
  },
};
