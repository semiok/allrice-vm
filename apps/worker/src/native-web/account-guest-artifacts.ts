import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PersonVmMemoryGuestPlan } from '@allrice/person-vm';
import {
  BrandMediaAiOutputSchema,
  brandMediaAiTool,
  brandMediaNativeParameters,
  brandMediaTools,
  brandMediaUsage,
} from '@allrice/contracts';
import type { AccountBrandMediaDescriptor } from './account-brand-media.js';

export const stageAArtifactRoot = '/run/allrice-stage-a';

export const accountBrandMediaDescriptor = {
  readTool: {
    name: brandMediaTools[0].dshWireName,
    description: brandMediaTools[0].description,
    parameters: brandMediaNativeParameters(brandMediaTools[0].input),
  },
  writeTool: {
    name: brandMediaAiTool,
    description:
      'Deliver the structured result of the currently admitted BrandMedia page action.',
    parameters: brandMediaNativeParameters(BrandMediaAiOutputSchema),
  },
  toolNames: [
    ...brandMediaTools.map(({ dshWireName }) => dshWireName),
    brandMediaAiTool,
  ],
  // rc.2 accepts this name. Personal ZIP Skill names are limited to 64
  // characters, so their name-only invocation and history stay distinct.
  skillName:
    'allrice-managed-brand-media-read-only-application-instructions-v1',
  skillContent: brandMediaUsage.content,
} satisfies AccountBrandMediaDescriptor;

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
