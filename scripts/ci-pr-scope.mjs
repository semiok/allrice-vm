import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const rootDocs = new Set(['README.md', 'CONTRIBUTING.md']);
const maintenanceScripts = new Set(
  [
    'm1-dog',
    'wake-when',
    'wake-when.threads',
    'wake_runtime.py',
    'test_m1_dog.py',
    'test_wake_when.py',
  ].map((path) => 'scripts/m1/' + path),
);

export function classifyPaths(paths) {
  if (
    !paths.length ||
    paths.some(
      (path) =>
        !rootDocs.has(path) &&
        !/^docs\/(?!runbooks\/|architecture\/allrice-2\.0\/).+\.md$/.test(
          path,
        ) &&
        !maintenanceScripts.has(path),
    )
  )
    return 'full';
  return paths.some((path) => maintenanceScripts.has(path))
    ? 'scripts'
    : 'docs';
}

export function ciScope(event, base, git) {
  if (event !== 'pull_request' || !/^[0-9a-f]{40}$/.test(base ?? ''))
    return 'full';
  try {
    // GitHub's PR head is the synthetic merge. Compare to its verified base
    // parent; a stale checkout, unavailable parent or failed diff uses full CI.
    if (git(['rev-parse', 'HEAD^1']).trim() !== base) return 'full';
    return classifyPaths(
      git(['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'])
        .split('\0')
        .filter(Boolean),
    );
  } catch {
    return 'full';
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(
    ciScope(process.argv[2], process.argv[3], (args) =>
      execFileSync('git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
      }),
    ),
  );
