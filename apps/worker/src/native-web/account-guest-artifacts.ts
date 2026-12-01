import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PersonVmMemoryGuestPlan } from '@allrice/person-vm';

export const stageAArtifactRoot = '/run/allrice-stage-a';

/** Read built release modules, never dependencies from an employee volume.
 * The bootstrap copies this closed list under Guest /run before privileged
 * private layout creation. */
export async function readStageAAccountGuestFiles(): Promise<
  PersonVmMemoryGuestPlan['files']
> {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@allrice/person-vm/linux-account-guest');
  const root = new URL('.', pathToFileURL(entry));
  const modules = [
    'linux-account-guest.js',
    'linux-employee-isolation.js',
    'linux-employee-layout.js',
    'linux-employee-seccomp.js',
  ];
  const workerModules = [
    'account-employee-tool-guard.js',
    'account-employee-workspaces.js',
    'account-guest-control.js',
    'account-goal-guest.js',
    'account-goal-service.js',
    'account-attachment-store.js',
    'account-guest-runtime.js',
    'account-terminal-provider.js',
    'account-pending-recovery.js',
    'employee-session-native.js',
    'employee-preset.js',
  ];
  return [
    {
      path: stageAArtifactRoot + '/package.json',
      contents: '{"type":"module"}',
      mode: 0o600,
    },
    ...(await Promise.all(
      workerModules.map(async (name) => ({
        path: stageAArtifactRoot + '/' + name,
        contents: await readFile(
          new URL('../../dist/native-web/' + name, import.meta.url),
          'utf8',
        ),
        mode: 0o600,
      })),
    )),
    ...(await Promise.all(
      modules.map(async (name) => ({
        path: stageAArtifactRoot + '/' + name,
        contents: await readFile(new URL(name, root), 'utf8'),
        mode: 0o600,
      })),
    )),
  ];
}

export const provisionStageAAccountGuest = `
  import { provisionLinuxAccountGuest } from '${stageAArtifactRoot}/linux-account-guest.js';
  await provisionLinuxAccountGuest(JSON.parse(process.argv[1]));
`;
