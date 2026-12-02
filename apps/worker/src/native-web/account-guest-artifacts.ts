import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PersonVmMemoryGuestPlan } from '@allrice/person-vm';

export const stageAArtifactRoot = '/run/allrice-stage-a';

/** The VM bootstrap needs only the Linux layout modules. Each account Host
 * launch stages the full closure anew, including on a retained work disk. */
export async function readStageAAccountGuestFiles(
  hostDirectory?: string,
): Promise<PersonVmMemoryGuestPlan['files']> {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@allrice/person-vm/linux-account-guest');
  const root = new URL('.', pathToFileURL(entry));
  const directory = hostDirectory ?? stageAArtifactRoot;
  const modules = [
    'linux-account-guest.js',
    'linux-employee-isolation.js',
    'linux-employee-layout.js',
    'linux-employee-seccomp.js',
  ];
  const workerModules = [
    'account-ant-collab.js',
    'account-employee-tool-guard.js',
    'account-employee-workspaces.js',
    'account-guest-control.js',
    'account-goal-guest.js',
    'account-goal-service.js',
    'account-attachment-store.js',
    'attachment-diagnostics.js',
    'account-guest-runtime.js',
    'account-terminal-provider.js',
    'account-pending-recovery.js',
    'employee-session-native.js',
    'employee-preset.js',
  ];
  return [
    {
      path: directory + '/package.json',
      contents: '{"type":"module"}',
      mode: 0o600,
    },
    ...(await Promise.all(
      (hostDirectory ? workerModules : []).map(async (name) => ({
        path: directory + '/' + name,
        contents: await readFile(
          new URL('../../dist/native-web/' + name, import.meta.url),
          'utf8',
        ),
        mode: 0o600,
      })),
    )),
    ...(await Promise.all(
      modules.map(async (name) => ({
        path: directory + '/' + name,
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
