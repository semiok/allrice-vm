import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { check } from './contracts.ts';

async function installedPackage(anchor: string, name: string, root: string) {
  // Like the ESM resolver, find the nearest package before applying exports.
  // The codec exposes its runtime only to importers, so resolve() with the
  // require condition cannot resolve its public modules or package.json.
  for (const path of createRequire(anchor).resolve.paths(name) ?? []) {
    const file = await realpath(join(path, name, 'package.json')).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      },
    );
    if (!file) continue;
    check(file.startsWith(root + '/'), 'runtime-package-outside-install');
    const value = JSON.parse(await readFile(file, 'utf8')) as {
      name?: string;
      version?: string;
    };
    check(value.name === name && value.version, 'runtime-package-identity');
    return { file, version: value.version };
  }
  throw Error('runtime-package-missing');
}

export async function runtimeIdentity(
  root: string,
  app: string,
  guestDshVersion?: string,
) {
  const base = await realpath(root);
  const anchor = join(base, app, 'package.json');
  const dsh = guestDshVersion
    ? undefined
    : await installedPackage(anchor, '@deepseek-ai/dsh', base);
  const modelAnchor = dsh?.file ?? anchor;
  const adapter = await installedPackage(
    modelAnchor,
    '@deepseek-ai/dsh-llm-pi-ai',
    base,
  );
  const codec = await installedPackage(
    adapter.file,
    '@earendil-works/pi-ai',
    base,
  );
  return {
    identity: {
      dsh: guestDshVersion ?? dsh!.version,
      adapter: adapter.version,
      codec: codec.version,
    },
    adapterModule: join(dirname(adapter.file), 'lib/index.js'),
  };
}

export type RuntimeIdentity = Awaited<
  ReturnType<typeof runtimeIdentity>
>['identity'];
