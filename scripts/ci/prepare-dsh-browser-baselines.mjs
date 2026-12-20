import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// The original comparison assets depend on the RC.2 client, including hooks
// removed in RC.4. Prepare from the frozen workspace outside the active install.
const revision = 'f9c7afb07b4a09e56d343abfc893ce6bae5c4c31';
const outputArgument = process.argv[2];
if (!outputArgument)
  throw Error('Missing historical browser artifact directory');
const output = resolve(outputArgument);
mkdirSync(output, { recursive: true });
const staging = mkdtempSync(join(dirname(output), 'dsh-browser-rc2-'));
const checkout = join(staging, 'checkout');
const archive = join(staging, 'source.tar');
const gitDirectory = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
  encoding: 'utf8',
}).trim();

try {
  mkdirSync(checkout);
  execFileSync('git', ['archive', '--output', archive, revision]);
  execFileSync('tar', ['-xf', archive, '-C', checkout]);
  execFileSync('pnpm', ['install', '--frozen-lockfile'], {
    cwd: checkout,
    stdio: 'inherit',
  });
  const evaluate = `
    import { writeEmployeePanelsBaseline } from './packages/dsh-web-composition/tests/employee-panels-baseline.ts';
    import { writeEmployeePanelsReferenceCarrier } from './packages/dsh-web-composition/tests/employee-panels-reference-carrier.ts';
    import { writeLegacySidebarBaseline } from './packages/dsh-web-composition/tests/legacy-sidebar-baseline.ts';
    const output = process.argv[1];
    await writeEmployeePanelsBaseline(output);
    await writeEmployeePanelsReferenceCarrier(output);
    await writeLegacySidebarBaseline(output);
  `;
  const environment = {
    ...process.env,
    GIT_DIR: gitDirectory,
    GIT_WORK_TREE: checkout,
    GIT_OPTIONAL_LOCKS: '0',
  };
  delete environment.ALLRICE_PANELS_REV2_ARTIFACT_DIR;
  delete environment.ALLRICE_SIDEBAR_BASELINE_ARTIFACT_DIR;
  execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', evaluate, output],
    {
      cwd: checkout,
      env: environment,
      stdio: 'inherit',
    },
  );
  renameSync(checkout, join(output, 'rc2-host'));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
