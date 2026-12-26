import { brandMediaPluginPublished } from '@allrice/contracts';
import { employeeMemoryPersonaGuidance } from '@allrice/contracts/native-runtime';
import {
  nativeAccountCompactionPlugins,
  nativeScopedModelPatches,
} from './model-task-presets.js';
import type { ModelRouteKey, ScopedModelRule } from '@allrice/model-gateway';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { composeEntries } from '@deepseek-ai/dsh-app-boot';
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  accountAttachmentMaxBytes,
  accountPromptImageBytes,
  accountPreviewMaxBytes,
  accountNativeProfileRestrictions,
  DEntrySelectionInputSchema,
  D_ENTRY_GOAL_MAX_ROUNDS,
  type DEntryEmployeePresetSnapshot,
  type DEntryIdentity,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import { readDEntryPrincipalHostArtifact } from '../d-entry/principal-artifact.js';
import type { readReleasedGuestProfile } from '../d-entry/released-profile.js';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  isMicrosandboxGuestIpv4,
  nativeWebAuthArtifact,
  PersonVmError,
  type PersonVmBinding,
  type PersonVmGuestCommand,
  type PersonVmMemoryGuestPlan,
  type PersonVmNativeWebAuthRequest,
  type PersonVmNativeWebGuestAddress,
} from '@allrice/person-vm';
import type { createPersonVmDshCommandMemoryPatch } from '@allrice/vm-memory/guest-plan';
import type { OpenManagedCarrier } from './account-capabilities/managed-carrier-wire.js';
import {
  nativeEmployeePresetPatches,
  nativeWebBundlePatches,
  nativeSearchToolPatches,
} from './search-tools.js';
import { nativeEmployeePersonaPatches } from './employee-instructions.js';
import {
  readNativeOwnerModules,
  readStageAAccountGuestFiles,
} from './account-guest-artifacts.js';
import { productionNativeMemoryToolDefinitions } from '../person-vm/production-native-memory.js';

/** Trusted host configuration for an ALREADY published loopback endpoint. No
 * port allocation, guest-selected target, or running-VM restart is performed. */
export type NativeWebConfiguration = Readonly<{
  origin: string;
  publicUrl: string;
  guestPort: number;
  dshHome: string;
  agentsHome: string;
  workdir: string;
  cliPath: string;
  startupTimeoutMs: number;
  terminalEnabled?: boolean;
  employeeInstructions?: string;
  nativeMemoryEnabled?: boolean;
  deferWorkspace?: true;
}> &
  (
    | Readonly<{
        principalProfile: NativePrincipalProfile;
        account?: never;
      }>
    | Readonly<{
        account: Readonly<{
          host: DEntryAccountHostKey;
          profiles: readonly NativePrincipalProfile[];
          presets: readonly DEntryEmployeePresetSnapshot[];
          seal: { runtimeDigest: string; bwrapSha256: string };
          secret: string;
          goalEnabled?: true;
          mcpServices?: true;
        }>;
      }>
  );

type NativePrincipalProfile = Pick<
  DEntryIdentity,
  | 'workspaceId'
  | 'employeeInstanceId'
  | 'employeeRevision'
  | 'employeeVersionId'
>;
export type NativeWebLaunch = Readonly<{
  binding: PersonVmBinding;
  auth: PersonVmNativeWebAuthRequest;
  files: PersonVmMemoryGuestPlan['files'];
  command: PersonVmGuestCommand;
}>;
export type NativeWebLaunchPlan = Omit<NativeWebLaunch, 'command'> &
  Readonly<{ commandWithoutHost: PersonVmGuestCommand }>;
export type NativeWebModelAdapter = Readonly<{
  origin: string;
  capability: string;
  provider: string;
  model: string;
  modelInfo: LlmResolvedModelInfo;
  managedStream?: true;
  openManagedStreamCarrier?: OpenManagedCarrier;
  accountModelSelection?: Readonly<{
    connectionId: string;
    openAiSolHigh?: () => boolean;
    platformApi?: true;
    codexAvailable?: (signal: AbortSignal) => Promise<boolean>;
  }>;
  scoped?: Readonly<{
    rules: readonly ScopedModelRule[];
    platformModels?: readonly LlmResolvedModelInfo[];
    compaction?: ModelRouteKey;
    title?: ModelRouteKey;
    models: readonly {
      provider: string;
      model: string;
      modelInfo: LlmResolvedModelInfo;
    }[];
  }>;
  historicalModels?: readonly LlmResolvedModelInfo[];
  webSearchEnabled?: boolean;
  materialsScienceEnabled?: boolean;
  vocationalTools?: readonly Readonly<{
    ref: string;
    name: string;
    version: string;
    description: string;
    parameters: Record<string, unknown>;
  }>[];
}>;

async function managedModelFiles(directory: string, cliPath: string) {
  const resolve = createRequire(import.meta.url);
  const dist = dirname(resolve.resolve('@allrice/model-gateway'));
  const modules = await Promise.all(
    [
      'dsh-provider.js',
      'memory-frames.js',
      'contract.js',
      'scoped-routes.js',
      'connection-read.js',
    ].map(async (name) => ({
      path: posix.join(directory, name),
      contents: await readFile(join(dist, name), 'utf8'),
      mode: 0o600,
    })),
  );
  return [
    ...modules,
    {
      path: posix.join(directory, 'model-connection.js'),
      contents: await readFile(
        resolve.resolve('@allrice/contracts/model-connection'),
        'utf8',
      ),
      mode: 0o600,
    },
    {
      path: posix.join(directory, 'package.json'),
      contents: JSON.stringify({
        type: 'module',
        imports: { '#model-connection': './model-connection.js' },
      }),
      mode: 0o600,
    },
    {
      path: posix.join(directory, 'native-llm.js'),
      contents: `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(${JSON.stringify(cliPath)});
export const { BlockAssembler, LlmAdapter, LlmError, ReasoningEffortId } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
);
`,
      mode: 0o600,
    },
  ];
}

export type NativeWebGuestProfile = Awaited<
  ReturnType<typeof readReleasedGuestProfile>
>;

/** Public Web entry with selectors only. Its normal login and current identity
 * checks still authorize the document and native operations. */
export function dEntryNativePublicUrl(
  origin: string,
  endpoint: Pick<DEntryIdentity, 'workspaceId' | 'employeeInstanceId'>,
) {
  const selection = DEntrySelectionInputSchema.parse({
    workspaceId: endpoint.workspaceId,
    employeeInstanceId: endpoint.employeeInstanceId,
  });
  return new URL(
    `/chatflow/4.0/${selection.workspaceId}/${selection.employeeInstanceId}/`,
    origin,
  ).href;
}

export async function prepareNativeWebLaunch(
  config: NativeWebConfiguration,
  binding: PersonVmBinding,
  profile: NativeWebGuestProfile,
  commandMemory?: ReturnType<typeof createPersonVmDshCommandMemoryPatch>,
  modelAdapter?: NativeWebModelAdapter,
): Promise<NativeWebLaunchPlan> {
  const principalBinding: PersonVmBinding = {
    organizationId: binding.organizationId,
    personId: binding.personId,
    vmId: binding.vmId,
    instanceId: binding.instanceId,
    leaseEpoch: binding.leaseEpoch,
  };
  let origin: URL, publicUrl: URL;
  if (config.nativeMemoryEnabled && !modelAdapter)
    throw new PersonVmError('PROVIDER_FAILED');
  try {
    origin = new URL(config.origin);
    publicUrl = new URL(config.publicUrl);
  } catch {
    throw new PersonVmError('PROVIDER_FAILED');
  }
  const auth = Object.freeze({
    dshHome: config.dshHome,
    nonce: randomUUID(),
    ...(modelAdapter
      ? { modelAdapterId: randomBytes(32).toString('hex') }
      : {}),
    origin: origin.href,
    timeoutMs: config.startupTimeoutMs,
  });
  const artifact = nativeWebAuthArtifact(auth);
  if (
    !Number.isInteger(config.guestPort) ||
    config.guestPort < 1 ||
    config.guestPort > 65535 ||
    !['http:', 'https:'].includes(publicUrl.protocol) ||
    publicUrl.username ||
    publicUrl.password ||
    config.publicUrl.includes('?') ||
    config.publicUrl.includes('#') ||
    [config.agentsHome, config.workdir, config.cliPath].some(
      (path) =>
        !posix.isAbsolute(path) ||
        posix.normalize(path) !== path ||
        path.includes('\0'),
    )
  )
    throw new PersonVmError('PROVIDER_FAILED');
  const directory = `${config.dshHome}/native-web`;
  const accountModules = directory + '/account-host';
  const profileDirectory = `${config.dshHome}/profiles/allrice-web`;
  if (
    !profile.some(({ path }) => path === 'package.json') ||
    profile.some(
      ({ path }) =>
        posix.isAbsolute(path) ||
        posix.normalize(path) !== path ||
        /(?:^|\/)\.\.(?:\/|$)|\0/.test(path),
    )
  )
    throw new PersonVmError('PROVIDER_FAILED');
  const modelDirectory = posix.join(directory, 'model-gateway');
  const modelFiles = modelAdapter
    ? await managedModelFiles(modelDirectory, config.cliPath)
    : [];
  const principalPlugin = `${directory}/current-principal.mjs`;
  const principalSource = await readDEntryPrincipalHostArtifact();
  const plugin = `${directory}/owner.mjs`,
    patch = `${directory}/owner.patch.json`;
  const ownerSource = await readFile(
    new URL(
      modelAdapter
        ? '../../dist/guest-native-web-owner.mjs'
        : '../../dsh/allrice-native-web-owner.mjs',
      import.meta.url,
    ),
    'utf8',
  );
  const modelOwner = `${directory}/owner-with-model.mjs`;
  const accountModelDefault = `${directory}/account-model-default.mjs`;
  const accountCompaction = `${directory}/account-compaction.mjs`;
  const searchPlugin = `${directory}/allrice-managed-web-search.mjs`;
  const searchSource = modelAdapter
    ? await readFile(
        new URL('../../dsh/allrice-managed-web-search.mjs', import.meta.url),
        'utf8',
      )
    : undefined;
  const modelPatches = modelAdapter
    ? modelAdapter.scoped
      ? nativeScopedModelPatches(modelAdapter.scoped)
      : nativeSearchToolPatches(modelAdapter.webSearchEnabled === true)
    : [];
  const presetPatches = nativeEmployeePresetPatches(modelPatches);
  const permissionPatches = [
    {
      id: 'sandbox-policy',
      config: { mode: 'workspace-write', workspaceRoot: config.workdir },
    },
    { id: 'approval', config: { policy: 'never' } },
    {
      id: 'permission',
      config: {
        defaultPreset: 'workspace-write',
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'never' },
          'workspace-write': {
            sandbox: 'workspace-write',
            approval: 'never',
          },
        },
      },
    },
  ];
  const managedPersona =
    config.employeeInstructions !== undefined || config.account !== undefined;
  const goalEnabled = config.account?.goalEnabled === true;
  let accountEntry;
  if (config.account) {
    if (!modelAdapter) throw new PersonVmError('PROVIDER_FAILED');
    const standard = composeEntries([
      ...nativeWebBundlePatches(),
      modelPatches,
      presetPatches,
      permissionPatches,
    ]).find(
      ({ id, name }) =>
        id === 'preset-standard' && name === '@deepseek-ai/dsh-agent-preset',
    );
    if (!standard?.config?.plugins) throw new PersonVmError('PROVIDER_FAILED');
    const { host, profiles, presets, seal, secret } = config.account;
    accountEntry = {
      id: 'allrice-account-guest-control',
      name: `file://${accountModules}/account-guest-control.js`,
      config: {
        host,
        seal,
        secret,
        employees: profiles.map(({ employeeInstanceId, workspaceId }) => ({
          employeeInstanceId,
          workspaceId,
        })),
        presets,
        ...(brandMediaPluginPublished && {
          brandMedia: (await import('./account-brand-media-descriptor.js'))
            .accountBrandMediaDescriptor,
        }),
        plugins: [
          ...nativeAccountCompactionPlugins(
            standard.config.plugins,
            accountCompaction,
          ),
          {
            id: 'allrice-employee-persona-guidance',
            name: `file://${accountModules}/account-system-prompt.js`,
            config: { employeePersonaGuidance: employeeMemoryPersonaGuidance },
          },
        ],
        cliPath: config.cliPath,
        reverseOrigin: modelAdapter.origin,
        ...(modelAdapter.webSearchEnabled && { webSearchEnabled: true }),
        ...(goalEnabled && { goalEnabled: true }),
        ...(config.account.mcpServices && { mcpServices: true }),
        attachmentUploadMaxBytes: accountAttachmentMaxBytes,
        previewMaxBytes: accountPreviewMaxBytes,
        egressCapability: modelAdapter.capability,
        turnContext: true,
        ...(modelAdapter.accountModelSelection && { modelSelection: true }),
        ...(modelAdapter.accountModelSelection?.platformApi && {
          platformApi: true,
        }),
        ...(modelAdapter.accountModelSelection?.openAiSolHigh?.() &&
          modelAdapter.scoped?.models.some(
            ({ provider, model }) =>
              provider === ACCOUNT_OPENAI_SOL_HIGH.provider &&
              model === ACCOUNT_OPENAI_SOL_HIGH.model,
          ) && {
            openAiSolHigh: {
              provider: ACCOUNT_OPENAI_SOL_HIGH.provider,
              model: ACCOUNT_OPENAI_SOL_HIGH.model,
              reasoningEffort: ACCOUNT_OPENAI_SOL_HIGH.reasoningEffort,
            },
          }),
      },
    };
  }
  return Object.freeze({
    binding: Object.freeze(principalBinding),
    auth,
    files: Object.freeze([
      ...(config.account
        ? [
            ...(await readStageAAccountGuestFiles(accountModules)),
            {
              path: accountCompaction,
              mode: 0o600,
              contents: `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { accountCompactionEngine } from './native-compaction.mjs';
const cli = createRequire(${JSON.stringify(config.cliPath)});
const require = createRequire(cli.resolve('@deepseek-ai/dsh-web-app/package.json'));
const compactionModule = require.resolve('@deepseek-ai/dsh-compaction-basic');
const { default: BasicCompaction } = await import(pathToFileURL(compactionModule).href);
const { LlmError } = await import(pathToFileURL(createRequire(compactionModule).resolve('@deepseek-ai/dsh-llm')).href);
export default accountCompactionEngine(BasicCompaction, LlmError);
`,
            },
          ]
        : []),
      { path: plugin, contents: ownerSource, mode: 0o600 },
      ...(config.employeeInstructions !== undefined
        ? [
            {
              path: `${config.dshHome}/AGENTS.md`,
              contents: config.employeeInstructions,
              mode: 0o600,
            },
          ]
        : []),
      ...(await readNativeOwnerModules(directory, Boolean(modelAdapter))),
      ...(modelAdapter
        ? [
            {
              path: modelOwner,
              mode: 0o600,
              contents: `import { applyNativeWebOwner } from './owner.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { registerManagedGatewayAdapter } from './model-gateway/dsh-provider.js';
import { accountRootModelRoutingProof, selectScopedModel } from './model-gateway/scoped-routes.js';
import { apply as applyManagedSearch, limitManagedSearchRequest, observeManagedSearchCalls } from './allrice-managed-web-search.mjs';
${
  config.account
    ? `import { inject as nativeInject, name } from './owner.mjs';
export { name };
export const inject = [...nativeInject, 'allriceAccountGuestReady'];`
    : `export { inject, name } from './owner.mjs';`
}
export function apply(ctx, config) {
  return applyNativeWebOwner(ctx, config, registerManagedGatewayAdapter, {
    async applyManagedSearch(scope, settings) {
      const require = createRequire(createRequire(settings.cliPath).resolve('@deepseek-ai/dsh-web-app/package.json'));
      const { WebError } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-web')).href);
      return applyManagedSearch(scope, settings, WebError);
    },
    observeManagedSearchCalls,
    limitManagedSearchRequest,
    selectScopedModel,
    ${config.account ? 'accountRootModelRoutingProof,' : ''}
    ${config.account ? "readAccountModel: ctx.get('allriceAccountGuestReady')?.readModel," : ''}
  });
}
`,
            },
          ]
        : []),
      ...(config.account && modelAdapter?.accountModelSelection
        ? [
            {
              path: accountModelDefault,
              mode: 0o600,
              contents: `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
export async function apply(ctx, { cliPath, ...selection }) {
  const require = createRequire(createRequire(cliPath).resolve('@deepseek-ai/dsh-base'));
  const { default: DefaultModel } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-agent-default-model')).href);
  // Mounted programmatically, so rc.2 has no shared profile entry to edit
  // when the Session Controller installs the Session-local selection.
  await ctx.plugin(DefaultModel, selection).await();
}
`,
            },
          ]
        : []),
      ...(searchSource
        ? [{ path: searchPlugin, contents: searchSource, mode: 0o600 }]
        : []),
      ...modelFiles,
      { path: principalPlugin, contents: principalSource, mode: 0o600 },
      {
        path: patch,
        contents: JSON.stringify([
          ...(config.account
            ? [
                { id: 'system-prompt', disabled: true },
                { id: 'tools', disabled: true },
                {
                  insert: [
                    {
                      id: 'allrice-account-system-prompt',
                      name: `file://${accountModules}/account-system-prompt.js`,
                      config: {
                        cliPath: config.cliPath,
                        prompt: managedPersona
                          ? {
                              includeHarnessIdentity: false,
                              personaPrefix: '',
                            }
                          : {},
                      },
                    },
                  ],
                },
              ]
            : []),
          ...(managedPersona
            ? [
                ...(!config.account
                  ? [
                      {
                        id: 'system-prompt',
                        config: {
                          includeHarnessIdentity: false,
                          personaPrefix: '',
                        },
                      },
                    ]
                  : []),
                { id: 'harness-dev-context', disabled: true },
              ]
            : []),
          {
            id: 'web-runtime',
            // rc.2 replaces config as a whole; CLI webStartup values are not merged.
            config: {
              openBrowser: false,
              publicUrl: publicUrl.href,
              surfaceContext: !managedPersona,
              printUrl: false,
            },
          },
          {
            insert: [
              {
                id: 'allrice-current-principal',
                name: `file://${principalPlugin}`,
                config: {
                  profile: config.account
                    ? config.account.profiles
                    : config.principalProfile,
                  binding: principalBinding,
                  moduleBase: config.cliPath,
                  ...(goalEnabled && { goalCommandAvailable: true }),
                },
              },
              {
                id: 'allrice-native-web-owner',
                name: `file://${modelAdapter ? modelOwner : plugin}`,
                config: {
                  artifactPath: artifact.path,
                  nonce: auth.nonce,
                  baseUrl: auth.origin,
                  workdir: config.workdir,
                  ...(config.deferWorkspace && { deferWorkspace: true }),
                  ...(modelAdapter
                    ? {
                        modelAdapter: {
                          ...modelAdapter,
                          openManagedStreamCarrier: undefined,
                          accountModelSelection: undefined,
                          id: auth.modelAdapterId,
                          cliPath: config.cliPath,
                          ...(config.nativeMemoryEnabled && {
                            memoryTools:
                              productionNativeMemoryToolDefinitions(),
                          }),
                        },
                      }
                    : {}),
                  ...(commandMemory
                    ? { commandMemoryPlugin: commandMemory[2].insert[0].name }
                    : {}),
                },
              },
              ...(accountEntry ? [accountEntry] : []),
              ...(goalEnabled
                ? [
                    {
                      id: 'allrice-account-goal-service',
                      name: `file://${accountModules}/account-goal-service.js`,
                      config: {
                        cliPath: config.cliPath,
                        defaultMaxGoalRounds: D_ENTRY_GOAL_MAX_ROUNDS,
                      },
                    },
                  ]
                : []),
            ],
          },
          ...(config.terminalEnabled === false
            ? [
                { id: 'terminal-controller', disabled: true },
                { id: 'ui-sidebar-terminal', disabled: true },
              ]
            : []),
          ...(config.account
            ? [
                ...accountNativeProfileRestrictions,
                // rc.2 terminates after two unanswered pings. Give the
                // private Worker–Guest link 30 s from the first unanswered
                // ping, matching MSB's published-port write stall budget.
                // TCP close and native job-exit handling stay independent.
                {
                  id: 'typert-gateway',
                  config: { websocketHeartbeatIntervalMs: 15_000 },
                },
                // A named rc.2 patch checks the existing package name. It
                // cannot replace it. Mount the account providers separately.
                { id: 'subprocess', disabled: true },
                { id: 'attachment-local', disabled: true },
                {
                  insert: [
                    {
                      id: 'allrice-account-subprocess',
                      name: `file://${accountModules}/account-terminal-provider.js`,
                      config: { cliPath: config.cliPath },
                    },
                    {
                      id: 'allrice-account-attachment-store',
                      name: `file://${accountModules}/account-attachment-store.js`,
                      config: {
                        dshHome: config.dshHome,
                        maxImageBytes: accountPromptImageBytes,
                        maxMessageImageBytes: accountPromptImageBytes,
                      },
                    },
                  ],
                },
                {
                  id: 'terminal-controller',
                  config: {
                    shell: {
                      path: '/bin/bash',
                      name: 'Bash',
                      args: ['--noprofile', '--norc'],
                    },
                    shellCandidates: [],
                  },
                },
              ]
            : [
                {
                  id: 'attachment-local',
                  config: { maxImageBytes: 20 * 1024 * 1024 },
                },
              ]),
          ...(commandMemory ?? []),
          ...modelPatches,
          ...(modelAdapter
            ? [
                { id: 'llm-pi-ai', disabled: true },
                { id: 'schedule', inject: ['allriceManagedScheduleReady'] },
                { id: 'web-search-deepseek', disabled: true },
                { id: 'web-deepseek-api', disabled: true },
                {
                  id: 'web',
                  config: {
                    searchProvider: 'deepseek-official',
                    ...(!config.account && { fetchProvider: 'http' }),
                  },
                },
                ...(config.account && modelAdapter.accountModelSelection
                  ? [
                      { id: 'agent-default-model', disabled: true },
                      {
                        insert: [
                          {
                            id: 'allrice-account-model-default',
                            name: `file://${accountModelDefault}`,
                            config: {
                              cliPath: config.cliPath,
                              provider: modelAdapter.provider,
                              model: modelAdapter.model,
                              reasoningEffort:
                                modelAdapter.modelInfo.reasoning?.defaultEffort,
                            },
                          },
                        ],
                      },
                    ]
                  : [
                      {
                        id: 'agent-default-model',
                        config: {
                          provider: modelAdapter.provider,
                          model: modelAdapter.model,
                        },
                      },
                    ]),
              ]
            : []),
          ...presetPatches,
          ...permissionPatches,
          ...(config.employeeInstructions !== undefined
            ? nativeEmployeePersonaPatches([
                ...modelPatches,
                ...presetPatches,
                ...permissionPatches,
              ])
            : []),
          // rc.2 applies this Host-owned overlay after profile and home patches.
          { id: 'session-log-deepseek', disabled: true },
          { id: 'ui-settings-session-log', disabled: true },
          { id: 'goal', disabled: true },
          { id: 'command-goal', disabled: !goalEnabled },
          { id: 'tool-goal', disabled: true },
          { id: 'goal-round-driver', disabled: !goalEnabled },
          ...(goalEnabled
            ? [{ id: 'allrice-readonly-goal', disabled: true }]
            : []),
          { id: 'ui-goal', disabled: true },
        ]),
        mode: 0o600,
      },
      ...profile.map(({ path, contents }) => ({
        path: `${profileDirectory}/${path}`,
        contents,
        mode: 0o600,
      })),
    ]),
    commandWithoutHost: Object.freeze({
      executable: 'node',
      args: Object.freeze([
        config.cliPath,
        '--profile',
        'allrice-web',
        '--patch',
        patch,
        '--no-open',
        '--port',
        String(config.guestPort),
        '--public-url',
        publicUrl.href,
        '--trusted-host',
        new URL(auth.origin).host,
        '--trusted-host',
        publicUrl.host,
      ]),
      env: Object.freeze({
        DSH_HOME: config.dshHome,
        DSH_AGENTS_HOME: config.agentsHome,
      }),
      workdir: config.workdir,
    }),
  });
}

export function nativeWebLaunchOnGuest(
  { commandWithoutHost, ...launch }: NativeWebLaunchPlan,
  guestAddress: PersonVmNativeWebGuestAddress,
): NativeWebLaunch {
  if (!isMicrosandboxGuestIpv4(guestAddress))
    throw new PersonVmError('PROVIDER_FAILED');
  return Object.freeze({
    ...launch,
    command: Object.freeze({
      ...commandWithoutHost,
      args: Object.freeze([...commandWithoutHost.args, '--host', guestAddress]),
    }),
  });
}
