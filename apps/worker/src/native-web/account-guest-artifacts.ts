import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PersonVmMemoryGuestPlan } from '@allrice/person-vm';

/** The owner entry has the same relative imports in source and in the
 * managed build. Both profiles stage the closure next to owner.mjs. */
export const nativeOwnerModules = [
  'allrice-agent-tree.mjs',
  'allrice-native-delivery-capture.mjs',
  'allrice-native-run-journal.mjs',
  'allrice-native-schedule-snapshot.mjs',
  'native-compaction.mjs',
  'native-input-origin.mjs',
  'native-model-request.mjs',
  'native-object-identity.mjs',
  'native-prompt-observer.mjs',
  'native-science-proxy.mjs',
  'native-tool-proof.mjs',
] as const;

export function readNativeOwnerModules(
  directory: string,
  built: boolean,
): Promise<PersonVmMemoryGuestPlan['files']> {
  const root = new URL(built ? '../../dist/' : '../../dsh/', import.meta.url);
  return Promise.all(
    nativeOwnerModules.map(async (name) => ({
      path: directory + '/' + name,
      contents: await readFile(new URL(name, root), 'utf8'),
      mode: 0o600,
    })),
  );
}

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
    'account-brand-media.js',
    'account-capabilities/brand-media-wire.js',
    'account-capabilities/brand-media-policy.js',
    'account-capabilities/execution-policy.js',
    'account-capabilities/history-projection.js',
    'account-capabilities/memory-frames.js',
    'account-capabilities/schedule-policy.js',
    'account-capabilities/shell-policy.js',
    'account-capabilities/subagent-policy.js',
    'account-capabilities/team-projection.js',
    'account-capabilities/turn-facts.js',
    'account-capabilities/vocational-policy.js',
    'account-capabilities/tool-selection.js',
    'account-capabilities/team-return-policy.js',
    'account-capabilities/guest-control.js',
    'account-capabilities/model-disclosure.js',
    'account-capabilities/native-proof.js',
    'account-capabilities/registry.js',
    'account-capabilities/skill-history.js',
    'account-capabilities/skill-load.js',
    'account-capabilities/team-history.js',
    'account-capabilities/team-lease-wire.js',
    'account-capabilities/team-lease.js',
    'account-capabilities/tool-disclosure.js',
    'account-capabilities/model-wire.js',
    'account-capabilities/turn-context-wire.js',
    'account-capabilities/managed-carrier-wire.js',
    'account-capabilities/schedule-wire.js',
    'account-capabilities/turn-context.js',
    'account-employee-tool-guard.js',
    'account-system-prompt.js',
    'account-tool-failure-budget.js',
    'account-employee-workspaces.js',
    'account-guest-control.js',
    'account-goal-guest.js',
    'account-goal-service.js',
    'account-attachment-store.js',
    'attachment-diagnostics.js',
    'account-guest-runtime.js',
    'account-metadata.js',
    'account-terminal-provider.js',
    'account-pending-recovery.js',
    'native-session-observation.js',
    'employee-session-native.js',
    'employee-preset.js',
  ];
  return [
    {
      path: directory + '/package.json',
      contents: '{"type":"module"}',
      mode: 0o600,
    },
    ...(hostDirectory
      ? [
          {
            path: directory + '/account-capabilities/session-binding-wire.js',
            contents: await readFile(
              require.resolve('@allrice/contracts/d-entry-employee-session-wire'),
              'utf8',
            ),
            mode: 0o600,
          },
          {
            path: directory + '/account-delegation-wire.js',
            contents: await readFile(
              require.resolve('@allrice/contracts/d-entry-delegation-tool'),
              'utf8',
            ),
            mode: 0o600,
          },
          {
            path: directory + '/account-capabilities/model-disclosure-wire.js',
            contents: await readFile(
              require.resolve('@allrice/contracts/d-entry-model-disclosure-wire'),
              'utf8',
            ),
            mode: 0o600,
          },
        ]
      : []),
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
