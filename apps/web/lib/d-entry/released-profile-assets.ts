import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { publicProfileStartupPath } from './public-profile-warmup';
import { publicProfileBundles } from './public-profile-bundles';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const index = z.strictObject({
  stamp: sha,
  paths: z.array(z.string()),
  startup: z.array(z.string()),
  bundles: publicProfileBundles,
});

export async function readLocalProfileAssets(
  entrypoint = process.argv[1],
  profile: 'employee' | 'account' = 'employee',
) {
  if (!entrypoint?.endsWith('/apps/web/server.mjs')) return undefined;
  try {
    const { stamp, paths, bundles, startup } = index.parse(
      JSON.parse(
        await readFile(
          join(
            dirname(entrypoint),
            profile === 'account'
              ? '.next/server/dsh-account-profile.json'
              : '.next/server/dsh-profile.json',
          ),
          'utf8',
        ),
      ),
    );
    const root = '/_next/static/dsh-profile/' + stamp + '/';
    return { stamp, root, paths: new Set(paths), bundles, startup };
  } catch {
    return undefined;
  }
}

/** Private document delivery may only use the exact authorized Worker seal. */
export async function readReleasedProfileAssets(
  manifestSha256: string,
  entrypoint?: string,
  profile: 'employee' | 'account' = 'employee',
) {
  if (!sha.safeParse(manifestSha256).success) return undefined;
  const release = await readLocalProfileAssets(entrypoint, profile);
  if (release?.stamp !== manifestSha256) return undefined;
  return {
    root: release.root,
    paths: release.paths,
    bundles: release.bundles,
    startup: startupUrls(release, profile),
  };
}

/** Warming only gets a list of code already staged in the public release. */
export async function readStartupProfileAssetUrls(
  entrypoint?: string,
  profile: 'employee' | 'account' = 'employee',
) {
  const release = await readLocalProfileAssets(entrypoint, profile);
  return release ? startupUrls(release, profile) : [];
}

function startupUrls(
  release: NonNullable<Awaited<ReturnType<typeof readLocalProfileAssets>>>,
  profile: 'employee' | 'account',
) {
  const staged = release.startup.filter((path) => release.paths.has(path));
  // Older account indexes named the employee entry. Such an index can still
  // serve the authorized document, but cannot describe its startup graph.
  if (
    profile === 'account' &&
    (!staged.includes('managed/employee-account-entry.js') ||
      !staged.includes('managed/employee-account-entry.css') ||
      staged.includes('managed/employee-web-entry.js'))
  )
    return [];
  return staged
    .map((path) => release.root + path)
    .filter((url) => publicProfileStartupPath.test(url));
}
