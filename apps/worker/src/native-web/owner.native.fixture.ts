import { accountBrandMediaDescriptor } from './account-brand-media-descriptor.js';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { expect, vi } from 'vitest';
import { composeEntries } from '@deepseek-ai/dsh-app-boot';
import {
  accountNativeProfileRestrictions,
  DSH_INSTALLED_DISTRIBUTION,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { readReleasedGuestProfile } from '../d-entry/released-profile.js';
import {
  PersonVmError,
  nativeWebAuthArtifact,
  type PersonVmBootstrapScope,
  type PersonVmManagedJob,
  type PersonVmPort,
} from '@allrice/person-vm';
import {
  NATIVE_WEB_AUTH_READER,
  parseNativeWebAuth,
} from '../../../../packages/person-vm/src/native-web-auth.ts';
import { runCommand } from '../../../../packages/person-vm/src/process.ts';
import {
  dEntryNativePublicUrl,
  prepareNativeWebLaunch,
  type NativeWebLaunch,
  type NativeWebLaunchPlan,
  type NativeWebModelAdapter,
} from './launch.js';
import { accountEmployeePresetTools } from './account-employee-tool-guard.js';
import { openNativeWebOwner } from './owner.js';
import { nativeWebBundlePatches } from './search-tools.js';

function launchOnTestHost({
  commandWithoutHost,
  ...staged
}: NativeWebLaunchPlan): NativeWebLaunch {
  return {
    ...staged,
    command: {
      ...commandWithoutHost,
      args: [...commandWithoutHost.args, '--host', '127.0.0.1'],
    },
  };
}

async function releaseNativeStartup(
  eventsPath: string,
  releasePath: string,
  authPath: string,
  signal: AbortSignal,
) {
  for (;;) {
    signal.throwIfAborted();
    const events = (await readFile(eventsPath, 'utf8')).split('\n');
    if (events.includes('before-app-ready')) {
      await expect(access(authPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      if (events.includes('reader-enoent')) {
        await writeFile(releasePath, '', { flag: 'wx' });
        return;
      }
    }
    // Directory notifications can coalesce under load. Wait for the
    // persisted witness within the owner's original startup deadline.
    await delay(20, undefined, { signal });
  }
}

async function isolatedCli(
  root: string,
  installedCli: string,
  goalEnabled: boolean,
) {
  const originalPackage = resolve(dirname(installedCli), '..');
  const sourceModules = resolve(originalPackage, '../..');
  const modules = join(root, 'runtime/node_modules');
  await mkdir(modules, { recursive: true });
  for (const name of await readdir(sourceModules)) {
    if (name.startsWith('.') || name === '@allrice') continue;
    if (!name.startsWith('@')) {
      await symlink(
        await realpath(join(sourceModules, name)),
        join(modules, name),
      );
      continue;
    }
    await mkdir(join(modules, name));
    for (const dependency of await readdir(join(sourceModules, name))) {
      if (name === '@deepseek-ai' && dependency === 'dsh') continue;
      const path = join(name, dependency);
      await symlink(
        await realpath(join(sourceModules, path)),
        join(modules, path),
      );
    }
  }
  // The guest principal imports only the public packages named by its sealed
  // build receipt. In the locked pnpm tree some live in the native hoist.
  const original = createRequire(installedCli);
  const principal = JSON.parse(
    await readFile(
      createRequire(import.meta.url).resolve(
        '@allrice/d-entry-principal/artifact',
      ),
      'utf8',
    ),
  ) as { modules: { specifier: string }[] };
  const dependencies = new Set(
    principal.modules.map(({ specifier }) =>
      specifier.split('/').slice(0, 2).join('/'),
    ),
  );
  dependencies.add('@deepseek-ai/dsh-llm');
  // The flattened Guest runtime exposes this public package to its CLI.
  if (goalEnabled) dependencies.add('@deepseek-ai/dsh-scope');
  for (const dependency of dependencies) {
    expect(dependency).toMatch(/^@deepseek-ai\/[a-z0-9-]+$/);
    const destination = join(modules, dependency);
    try {
      await access(destination);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      const resolveDependency =
        dependency === '@deepseek-ai/dsh-scope'
          ? createRequire(import.meta.url)
          : original;
      await symlink(
        dirname(resolveDependency.resolve(dependency + '/package.json')),
        destination,
      );
    }
  }
  const pkg = join(modules, '@deepseek-ai/dsh');
  await cp(originalPackage, pkg, { recursive: true });
  return join(pkg, 'lib/bin.js');
}

export async function setupNativeWebFixture(
  installedCli: string | undefined,
  roots: string[],
  cleanup: (() => Promise<void>)[],
  prepareScope?: (
    scope: PersonVmBootstrapScope,
    lifetime: AbortController,
  ) => void,
  isolated?: {
    accountHost?: true;
    accountHostKey?: DEntryAccountHostKey;
    accountControlSecret?: string;
    accountVocationalControl?: true;
    accountSteerControl?: true;
    openManagedCarrier?: Parameters<
      typeof openNativeWebOwner
    >[0]['openManagedCarrier'];
    accountSubagentControl?: true;
    additionalAccountEmployees?: readonly DEntryIdentity[];
    accountGoalEnabled?: boolean;
    accountBrandMedia?: 'synthetic' | 'production-control';
    startupTimeoutMs?: number;
    resetProbe?: boolean;
    onPublicationDiagnostic?: (text: string) => void;
    onScheduleDiagnostic?: (text: string) => void;
    nativeToolEvidenceProbe?: string;
    nativeMemoryEnabled?: boolean;
    nativeMemoryAdvisories?: true;
    timeContextRefreshMs?: number;
    identity?: Omit<DEntryIdentity, 'threadId'>;
    loginSessionId?: string;
    employeeInstructions?: string;
    terminalIdleTimeoutMs?: number;
    historicalModels?: NativeWebModelAdapter['historicalModels'];
    scheduleClock?: true;
  },
  managedModel?: NativeWebModelAdapter,
  beforePrompt?: Parameters<typeof openNativeWebOwner>[0]['beforePrompt'],
) {
  const isolateProfile = isolated !== undefined;
  if (!installedCli)
    throw Error('The installed DSH generation CLI is required');
  expect(
    createHash('sha256')
      .update(await readFile(installedCli))
      .digest('hex'),
  ).toBe(DSH_INSTALLED_DISTRIBUTION.cliEntrypointSha256);
  const pkg = JSON.parse(
    await readFile(resolve(dirname(installedCli), '../package.json'), 'utf8'),
  );
  expect(pkg).toMatchObject({
    name: '@deepseek-ai/dsh',
    version: DSH_INSTALLED_DISTRIBUTION.version,
  });
  const root = await mkdtemp('/tmp/ar-native-web-');
  roots.push(root);
  // Give the published CLI the same private runtime package root as the
  // sealed Guest. A workspace pnpm symlink can otherwise select the builder's
  // same-name AllRice profile before the fixture's sealed profile.
  const cliPath = await isolatedCli(
    root,
    await realpath(installedCli),
    isolated?.accountGoalEnabled === true,
  );
  const captureStartup = Boolean(
    isolated?.accountSubagentControl || managedModel?.vocationalTools?.length,
  );
  const release = join(root, 'sealed-worker-profile');
  const producer = await import(
    new URL(
      '../../../../packages/dsh-web-composition/build-web-entry.mjs',
      import.meta.url,
    ).href
  );
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  await producer.prepareEmployeeWebServiceArtifact(
    release,
    head,
    undefined,
    true,
    isolated?.accountHost ? accountNativeProfileRestrictions : [],
  );
  const artifact = await readFile(join(release, 'artifact.json'));
  const seal = Object.freeze({
    directory: release,
    manifestSha256: createHash('sha256').update(artifact).digest('hex'),
  });
  const releaseSignal = new AbortController().signal;
  const profile = await readReleasedGuestProfile(seal, releaseSignal);
  const dshHome = join(root, 'dsh');
  const toolEvidenceProbe = join(
    dshHome,
    'native-web/fixture-tool-evidence.mjs',
  );
  await expect(access(dshHome)).rejects.toMatchObject({ code: 'ENOENT' });
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  const accountHost = isolated?.accountHostKey;
  const binding = {
    vmId: accountHost?.vmId ?? randomUUID(),
    instanceId: accountHost?.instanceId ?? randomUUID(),
    personId:
      accountHost?.personId ?? isolated?.identity?.personId ?? randomUUID(),
    organizationId:
      accountHost?.organizationId ??
      isolated?.identity?.organizationId ??
      randomUUID(),
    leaseEpoch: accountHost?.leaseEpoch ?? 1,
  };
  // Test-owned endpoint facts; no production roster or authority is manufactured.
  const principalProfile = {
    workspaceId: isolated?.identity?.workspaceId ?? randomUUID(),
    employeeInstanceId: isolated?.identity?.employeeInstanceId ?? randomUUID(),
    employeeRevision: isolated?.identity?.employeeRevision ?? 1,
    employeeVersionId: isolated?.identity?.employeeVersionId ?? randomUUID(),
  };
  const configuration = {
    origin: `http://127.0.0.1:${port}/`,
    publicUrl: dEntryNativePublicUrl(
      `http://127.0.0.1:${port}`,
      principalProfile,
    ),
    guestPort: port,
    dshHome,
    agentsHome: join(root, 'agents'),
    workdir:
      isolated?.accountBrandMedia === 'production-control' ||
      isolated?.accountVocationalControl
        ? await realpath(root)
        : root,
    cliPath,
    startupTimeoutMs: isolated?.startupTimeoutMs ?? 10_000,
    nativeMemoryEnabled: isolated?.nativeMemoryEnabled,
    principalProfile,
    employeeInstructions: isolated?.employeeInstructions,
    ...(isolated?.accountHost && {
      account: {
        host: accountHost ?? {
          ...binding,
          generation: randomUUID(),
        },
        profiles: [
          principalProfile,
          ...(isolated.additionalAccountEmployees ?? []).map(
            ({
              workspaceId,
              employeeInstanceId,
              employeeRevision,
              employeeVersionId,
            }) => ({
              workspaceId,
              employeeInstanceId,
              employeeRevision,
              employeeVersionId,
            }),
          ),
        ],
        presets: [],
        seal: { runtimeDigest: '1'.repeat(64), bwrapSha256: '2'.repeat(64) },
        secret: isolated.accountControlSecret ?? '3'.repeat(64),
        ...(isolated.accountGoalEnabled && { goalEnabled: true as const }),
      },
    }),
  };
  const accountModel: NativeWebModelAdapter | undefined = isolated?.accountHost
    ? {
        origin: 'http://127.0.0.1:1',
        capability: 'q'.repeat(43),
        provider: 'openai-codex',
        model: 'fixture-codex',
        historicalModels: isolated.historicalModels,
        accountModelSelection: { connectionId: randomUUID() },
        scoped: {
          rules: [],
          models: [
            {
              provider: 'openai-codex',
              model: 'fixture-alternative',
              modelInfo: {
                provider: 'openai-codex',
                id: 'fixture-alternative',
                name: 'fixture-alternative',
                inputModalities: ['text'],
              },
            },
          ],
        },
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-codex',
          name: 'fixture-codex',
          inputModalities: ['text'],
        },
      }
    : undefined;
  const launch = launchOnTestHost(
    await prepareNativeWebLaunch(
      configuration,
      binding,
      profile,
      undefined,
      managedModel ?? accountModel,
    ),
  );
  const bootGate = join(root, 'native-startup-gate.mjs');
  const managedShell = join(root, 'native-account-shell.mjs');
  const eventPrefix = join(root, 'native-startup');
  const readerTrace = join(root, 'trace-native-reader.mjs');
  const accountModuleDirectory = join(dshHome, 'native-web', 'account-host');
  const accountModuleUrl = (name: string) =>
    pathToFileURL(join(accountModuleDirectory, name)).href;
  async function stage(ownerLaunch: NativeWebLaunch) {
    for (const file of ownerLaunch.files) {
      await mkdir(dirname(file.path), { recursive: true });
      let contents = file.contents;
      if (
        isolateProfile &&
        file.path === join(dshHome, 'native-web/owner.patch.json')
      ) {
        const patch = JSON.parse(contents);
        if (isolated.accountHost) {
          for (const name of [
            'package.json',
            'account-guest-control.js',
            'account-brand-media.js',
            'account-attachment-store.js',
            'account-terminal-provider.js',
            'attachment-diagnostics.js',
            'linux-account-guest.js',
          ]) {
            expect(ownerLaunch.files).toContainEqual(
              expect.objectContaining({
                path: join(accountModuleDirectory, name),
                mode: 0o600,
              }),
            );
          }
          // rc.2 skips mismatched names instead of replacing the package.
          // Assert the effective launch, before changing it for macOS.
          const composed = composeEntries([...nativeWebBundlePatches(), patch]);
          for (const id of [
            'subprocess',
            'attachment-local',
            'web-search-deepseek',
            'web-deepseek-api',
            'web-fetch-http',
          ])
            expect(composed.find((entry) => entry.id === id)?.disabled).toBe(
              true,
            );
          expect(composed.find((entry) => entry.id === 'web')?.config).toEqual({
            searchProvider: 'deepseek-official',
          });
          if (
            isolated.nativeMemoryEnabled ||
            isolated.timeContextRefreshMs !== undefined ||
            isolated.accountSubagentControl ||
            isolated.accountBrandMedia ||
            managedModel?.webSearchEnabled ||
            managedModel?.vocationalTools?.length
          ) {
            // This fixture does not provision employee presets on macOS.
            // Use the production tool roster for its stock stand-in preset.
            const standard = composed.find(
              ({ id }) => id === 'preset-standard',
            );
            if (!standard?.config?.plugins)
              throw Error('Missing standard preset');
            patch.push({
              id: standard.id,
              config: {
                ...standard.config,
                plugins: accountEmployeePresetTools(
                  standard.config.plugins,
                ).map((plugin) =>
                  isolated.timeContextRefreshMs !== undefined &&
                  plugin.name === '@deepseek-ai/dsh-time-context'
                    ? {
                        ...plugin,
                        config: {
                          refreshIntervalMs: isolated.timeContextRefreshMs,
                        },
                      }
                    : plugin,
                ),
              },
            });
          }
          // Stand in for Linux provisioning. The fixture plugin imports the
          // production controls from the staged Guest closure.
          type Entry = { id: string; name: string; config?: unknown };
          const entries: Entry[] = patch.flatMap(
            ({ insert }: { insert?: Entry[] }) => insert ?? [],
          );
          const goal = entries.find(
            ({ id }) => id === 'allrice-account-goal-service',
          );
          if (isolated.accountGoalEnabled) {
            expect(goal?.name).toBe(
              accountModuleUrl('account-goal-service.js'),
            );
            expect(ownerLaunch.files).toContainEqual(
              expect.objectContaining({
                path: join(accountModuleDirectory, 'account-goal-service.js'),
              }),
            );
          } else expect(goal).toBeUndefined();
          const control = entries.find(
            ({ id }) => id === 'allrice-account-guest-control',
          );
          if (control?.name !== accountModuleUrl('account-guest-control.js'))
            throw Error('Expected the production account Guest control module');
          control.name = pathToFileURL(managedShell).href;
          if (isolated.accountBrandMedia)
            control.config = {
              ...(control.config as object),
              brandMedia: accountBrandMediaDescriptor,
            };
          const subprocess = entries.find(
            ({ id }) => id === 'allrice-account-subprocess',
          );
          if (
            subprocess?.name !==
            accountModuleUrl('account-terminal-provider.js')
          )
            throw Error(
              'Expected the A2 subprocess provider in a production account launch',
            );
          subprocess.name = '@deepseek-ai/dsh-subprocess-local';
          delete subprocess.config;
          const attachments = entries.find(
            ({ id }) => id === 'allrice-account-attachment-store',
          );
          if (
            attachments?.name !==
            accountModuleUrl('account-attachment-store.js')
          )
            throw Error('Expected the account attachment store');
          attachments.name = new URL(
            '../../dist/native-web/account-attachment-store.js',
            import.meta.url,
          ).href;
        }
        if (isolated.terminalIdleTimeoutMs !== undefined) {
          // The native activity hook supports zsh and Bash 4.4+, not
          // arbitrary login shells or macOS's bundled Bash.
          const name = process.platform === 'darwin' ? 'zsh' : 'bash';
          patch.push({
            id: 'terminal-controller',
            config: {
              shell: { name, path: `/bin/${name}`, args: ['-i'] },
              unattendedTimeoutMs: isolated.terminalIdleTimeoutMs,
              activityPollIntervalMs: 250,
            },
          });
        }
        patch.push({
          insert: [
            {
              id: 'fixture-native-startup-gate',
              name: pathToFileURL(bootGate).href,
            },
          ],
        });
        if (isolated.nativeToolEvidenceProbe)
          patch.push({
            insert: [
              {
                id: 'fixture-tool-evidence',
                name: pathToFileURL(toolEvidenceProbe).href,
              },
            ],
          });
        contents = JSON.stringify(patch);
      }
      await writeFile(file.path, contents, { mode: file.mode });
    }
  }
  await stage(launch);
  if (isolated?.accountHost)
    await writeFile(
      managedShell,
      `import { AsyncLocalStorage } from 'node:async_hooks';
       import { mkdir } from 'node:fs/promises';
       import { join } from 'node:path';
       import { appendPluginRecord, pluginRecordOf } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session-store')).href)};
       import {accountEmployeePresetTools,createAccountShellExecutor,createAccountSubagentAuthority,installAccountEmployeeTools,loadAccountEmployeeToolModules} from ${JSON.stringify(accountModuleUrl('account-employee-tool-guard.js'))};
       import { accountHistoryRecord } from ${JSON.stringify(accountModuleUrl('account-capabilities/team-history.js'))};
       import { skillHistoryRecord } from ${JSON.stringify(accountModuleUrl('account-capabilities/skill-history.js'))};
       import { createAccountGuestBrandMedia, createAccountGuestDelegationTool, createAccountSteerInboxCommands, createAccountVocationalTools, nativeDelegationResult, readAccountNativeInbox, readAccountAntCollabStatus, setAccountAntCollabStatus, readAccountGuestSessionBinding, readAccountGuestSubagentGrant, readAccountGuestTeamGrant, readAccountGuestVocationalTools, readNativeDelegationJournal } from ${JSON.stringify(accountModuleUrl('account-guest-control.js'))};
       import { createAccountAntCollab, createAccountAntCollabPreferenceStore } from ${JSON.stringify(accountModuleUrl('account-ant-collab.js'))};
       import { assertNativeEmployeeAgent, createNativeEmployeeSessionPort, installNativeEmployeeExecutionAuthority } from ${JSON.stringify(accountModuleUrl('employee-session-native.js'))};
       export const inject = ['tools', 'fs', 'sessionProjections', 'sessionQuery', 'workingDirectory', 'shellEnv', 'userQuestions', 'allricePrincipal',
         ...(${isolated.accountGoalEnabled === true} ? ['goals'] : []),
         ...(${Boolean(isolated.nativeMemoryEnabled || isolated.accountGoalEnabled || isolated.accountBrandMedia || isolated.accountSubagentControl || managedModel?.vocationalTools?.length)} ? ['systemPrompt'] : []),
         'skills',
         ...(${Boolean(managedModel?.vocationalTools?.length || isolated.accountVocationalControl)} ? ['connection'] : []),
         ...(${Boolean(managedModel?.vocationalTools?.length && !isolated.accountVocationalControl)} ? ['sessionController'] : []),
         ...(${Boolean(managedModel?.vocationalTools?.length)} ? ['fileUploads'] : []),
         ...(${isolated.accountSteerControl === true} ? ['attachments'] : []),
         ...(${Boolean(isolated.nativeMemoryEnabled || managedModel?.vocationalTools?.length || isolated.accountSubagentControl || isolated.accountBrandMedia === 'production-control')} ? ['agents'] : []),
         ...(${isolated.accountBrandMedia === 'production-control' || isolated.accountVocationalControl === true} ? ['agentPresets'] : []),
         ...(${isolated.accountVocationalControl === true} ? ['sessionController', 'sessionPersistence', 'sessions', 'storageDomain', 'workspaceRegistry'] : []),
         ...(${isolated.accountSubagentControl === true} ? ['subagents'] : [])];
       export async function apply(ctx, config) {
         if (${isolated.nativeMemoryAdvisories === true}) {
           const { createUserMessage } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm')).href)});
           ctx.on('agent/pre-step', async ({ turn, step }, next) => {
             const decision = await next();
             if (decision.kind !== 'enter' || turn !== 1 || step !== 1) return decision;
             const advisories = [
               { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'fixture-skill', description: 'Fixture skill catalog' }] },
               { kind: 'model-selection', form: 'notice', summary: 'Fixture model selection' },
             ];
             return {
               ...decision,
               messages: [...decision.messages, ...advisories.map(source => createUserMessage({
                 source, content: [{ type: 'text', text: 'Native pre-step advisory fixture' }],
               }))],
             };
           }, { global: true });
         }
         if (${isolated.nativeMemoryEnabled === true || isolated.accountBrandMedia === 'synthetic'}) {
           const {appendFileSync} = await import('node:fs');
           ctx.on('session/event', (session,event) => {
             if (event.type === 'tool/result') appendFileSync(${JSON.stringify(join(root, 'tool-outcomes.jsonl'))},
               JSON.stringify({sessionId:session.id,callId:event.data.message.toolCallId,isError:event.data.message.isError,code:event.data.error?.code})+'\\n');
           },{global:true});
         }
         if (${isolated.onScheduleDiagnostic !== undefined}) {
           ctx.logger.exporter({ levels: { default: 2 }, export({ type, args }) {
             const [warning] = args;
             if (type === 'warn' && typeof warning === 'string' && warning.startsWith('schedule: '))
               process.stderr.write(warning + '\\n');
           } });
         }
         if (${Boolean(managedModel?.vocationalTools?.length)}) {
           // Stage the upload through the native service on the isolated
           // CLI. This fixture does not publish into a Linux /work volume.
           ctx.connection.fetch.register({
             path: '/api/allrice-account/attachment', methods: ['POST'], requestBody: 'streaming',
             async fetch(request) {
               const url = new URL(request.url);
               if (request.headers.get('x-allrice-account-control') !== config.secret || !request.body)
                 return new Response(null, {status: 404});
               const mediaType = url.searchParams.get('mediaType');
               const input = {
                 sessionId: url.searchParams.get('sessionId'),
                 name: url.searchParams.get('name') ?? undefined,
                 data: request.body,
                 signal: request.signal,
               };
               const value = mediaType === null
                 ? await ctx.fileUploads.uploadStream(input)
                 : await ctx.fileUploads.uploadImageStream({ ...input, mediaType });
               return Response.json({ok: true, value});
             },
           });
         }
         const goalEnabled = config.goalEnabled === true;
         if (goalEnabled !== ${isolated.accountGoalEnabled === true})
           throw Error('Account Goal startup flag does not match the fixture');
         if (goalEnabled) {
           const { loadAccountGoalTools } = await import(${JSON.stringify(accountModuleUrl('account-goal-guest.js'))});
           await loadAccountGoalTools(ctx, ${JSON.stringify(cliPath)});
         }
         const modules = await loadAccountEmployeeToolModules(${JSON.stringify(cliPath)}, config.webSearchEnabled);
         if (${isolated.nativeMemoryEnabled === true} || goalEnabled || config.webSearchEnabled || ${Boolean(managedModel?.vocationalTools?.length)} || ${Boolean(isolated.accountBrandMedia || isolated.accountSubagentControl)}) {
           ctx.provide('allriceAccountWorkspaceScope', {
             permits: (identity) => config.employees.some(({ employeeInstanceId, workspaceId }) =>
               employeeInstanceId === identity.employeeInstanceId && workspaceId === identity.workspaceId),
           });
           const lifetime = new AbortController();
           ctx.on('dispose', () => lifetime.abort());
           let brandMedia, brandOrigin, joinContextSections, antCollab, delegationOrigin, subagents, readToolTurn, subagentDisclosure;
           const enrolled = new Map();
           if (${isolated.accountVocationalControl === true}) {
             const { createScope } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-scope')).href)});
             const { z } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('zod')).href)});
             ({ joinContextSections } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-system-prompt')).href)}));
             if (${isolated.accountSubagentControl === true}) {
               if (config.modelSelection) {
                 // Match the account Guest's relay and dispatch writers on scoped model calls.
                 const { installModelDisclosureHistory } = await import(${JSON.stringify(accountModuleUrl('account-capabilities/model-disclosure.js'))});
                 subagentDisclosure = installModelDisclosureHistory(ctx, z, { appendPluginRecord, pluginRecordOf });
               }
               subagents = createAccountSubagentAuthority(ctx, z, (id, signal, forExecution, returnProjection) =>
                 readAccountGuestSubagentGrant(config, id, signal, z, forExecution, returnProjection));
               const native = (binding) => {
                 if (!binding) return null;
                 const workspace = enrolled.get(binding.employeeInstanceId);
                 return workspace
                   ? { ...binding, cwd: workspace.cwd }
                   : {
                       ...binding,
                       cwd: ${JSON.stringify(configuration.workdir)},
                       preset: { ...binding.preset, agentPreset: 'standard' },
                     };
               };
               ctx.effect(() => installNativeEmployeeExecutionAuthority(ctx, {
                 lifetime: lifetime.signal,
                 async registerChild(parent, id, signal) {
                   const subagentGrantEpoch = subagents.spawningEpoch(parent);
                   const response = await fetch(new URL('/v1/account-control', config.reverseOrigin), {
                     method: 'POST',
                     signal,
                     headers: {
                       authorization: 'Bearer ' + config.egressCapability,
                       'x-allrice-account-control': config.secret,
                       'content-type': 'application/json',
                     },
                     body: JSON.stringify({ generation: config.host.generation, command: 'register-child', args: { parent, id, subagentGrantEpoch } }),
                   });
                   if (!response.ok) throw Error('Fixture child registration refused');
                   return native(await response.json());
                 },
                 async readCurrent(id, signal) {
                   const current = await readAccountGuestSessionBinding(config, lifetime.signal, id, signal);
                   return native(current?.binding);
                 },
               }));
             }
             const { z: storageZod } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('zod-dsh')).href)});
             const preferences = createAccountAntCollabPreferenceStore(ctx, storageZod);
             await preferences.ensureAvailable();
             antCollab = createAccountAntCollab(ctx, {
               createScope,
               delegationTool: createAccountGuestDelegationTool(ctx, config, lifetime.signal, z, {
                 readOrigin: id => delegationOrigin?.(id) ?? null,
                 assertAgent(agent, binding) {
                   const workspace = enrolled.get(binding.employeeInstanceId);
                   if (workspace) {
                     if (workspace.id !== binding.nativeWorkspaceId)
                       throw Error('Unexpected colleague workspace');
                     assertNativeEmployeeAgent(ctx, agent, { ...binding, cwd: workspace.cwd });
                   } else {
                     if (binding.employeeInstanceId !== config.employees[0].employeeInstanceId)
                       throw Error('Missing colleague enrollment');
                     assertNativeEmployeeAgent(ctx, agent, {
                       ...binding,
                       cwd: ${JSON.stringify(configuration.workdir)},
                       preset: { ...binding.preset, agentPreset: 'standard' },
                     });
                   }
                 },
               }),
             }, preferences, {
               signal: lifetime.signal,
               readGrant: (id, signal, forExecution) =>
                 readAccountGuestTeamGrant(config, lifetime.signal, id, signal, z, forExecution),
             });
             ctx.effect(() => async () => {
               await antCollab.close();
               await preferences.close();
             });
             const sessions = createNativeEmployeeSessionPort(ctx, accountEmployeePresetTools(config.plugins));
             const steer = ${isolated.accountSteerControl === true} && createAccountSteerInboxCommands(ctx, config.host,
               (await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm')).href)})).createUserMessage);
             ctx.connection.fetch.register({
               path: '/api/allrice-account/control', methods: ['POST'], requestBody: 'buffered',
               async fetch(request) {
                 const body = await request.json();
                 if (request.headers.get('x-allrice-account-control') !== config.secret ||
                     body.generation !== config.host.generation)
                   return new Response(null, {status: 404});
                 const { id, grantEpoch } = body.args;
                 const signal = request.signal;
                 if (body.command === 'read-thread-trajectory') {
                   try {
                     const { readThreadTrajectoryCommand } = await import(${JSON.stringify(accountModuleUrl('account-capabilities/thread-diagnostics/journal.js'))});
                     const { expandAssistantStream, chunkHasVisibleText } = await import(${JSON.stringify(pathToFileURL(createRequire(cliPath).resolve('@deepseek-ai/dsh-llm')).href)});
                     return Response.json({ value: await readThreadTrajectoryCommand(ctx.sessionPersistence, body.args, signal, { expand: expandAssistantStream, visible: chunkHasVisibleText }) });
                   } catch (error) {
                     return Response.json({ fixtureFailure: String(error).slice(0, 256) });
                   }
                 }
                 if (body.command === 'read-ant-collab')
                   return Response.json({ value: await readAccountAntCollabStatus(
                     body.args, signal, antCollab, preferences.available, z) });
                 if (body.command === 'set-ant-collab')
                   return Response.json({ value: await setAccountAntCollabStatus(
                     body.args, signal, antCollab, z) });
                 if (body.command === 'read-ant-collab-preference')
                   return Response.json({ value: body.args.storedOnly === true
                     ? await antCollab.readReturnPreference(id, grantEpoch, signal)
                     : antCollab.read(id, grantEpoch) });
                 if (steer && Object.hasOwn(steer, body.command)) {
                   const { binding } = body.args;
                   const workspace = enrolled.get(binding.employeeInstanceId);
                   const home = ${JSON.stringify(configuration.workdir)};
                   const primary = !workspace &&
                     binding.employeeInstanceId === config.employees[0].employeeInstanceId &&
                     ctx.workspaceRegistry.list().some(entry =>
                       entry.id === binding.nativeWorkspaceId &&
                       entry.path === home &&
                       entry.sessionIds.includes(binding.nativeSessionId));
                   if (!primary && workspace?.id !== binding.nativeWorkspaceId)
                     return new Response(null, {status: 403});
                   const args = { ...body.args, binding: workspace
                     ? { ...binding, cwd: workspace.cwd }
                     : { ...binding, cwd: home, preset: { ...binding.preset, agentPreset: 'standard' } } };
                   return Response.json({ value: await steer[body.command](args, signal) });
                 }
                 if (steer && body.command === 'has-attachment-receipts') {
                   const { binding, receipts } = body.args;
                   const live = ctx.agents.get(binding.nativeSessionId);
                   return Response.json({ value: Boolean(live && receipts.every(receipt => ctx.fileUploads.resolve(live, receipt))) });
                 }
                 if (steer && body.command === 'fixture-native-adoptions') {
                   const journal = await readNativeDelegationJournal(ctx, id, signal);
                   return Response.json({ value: journal.events.slice(journal.inheritedEventCount)
                     .filter(event => event.type === 'user/message' && body.args.messageIds.includes(event.data.id))
                     .map(event => ({ id: event.data.id, source: event.data.source, content: event.data.content })) });
                 }
                 if (body.command === 'read-inbox')
                   return Response.json({
                     value: await readAccountNativeInbox(ctx, body.args, signal),
                   });
                 if (${isolated.accountSubagentControl === true} && body.command === 'fixture-subagent-queue') {
                   const agent = ctx.agents.get(id);
                   if (!agent) return new Response(null, { status: 404 });
                   return Response.json({ value: [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
                     .map(({ source }) => ({ kind: source?.kind, sender: source?.senderSessionId })) });
                 }
                 if (${isolated.accountSubagentControl === true} && body.command === 'fixture-subagent-reply') {
                   const journal = await readNativeDelegationJournal(ctx, id, signal);
                   const reply = journal.events.slice(journal.inheritedEventCount).findLast(
                     event => event.type === 'assistant/message' && !event.data.interrupted,
                   );
                   return Response.json({ value: reply?.data.message.content
                     .filter(block => block.type === 'text').map(block => block.text).join('') ?? null });
                 }
                 if (${isolated.accountSubagentControl === true} && body.command === 'fixture-subagent-turn') {
                   const journal = await readNativeDelegationJournal(ctx, id, signal);
                   const events = journal.events.slice(journal.inheritedEventCount);
                   if (body.args.inspect === true) return Response.json({ value: events.slice(-18).map(event => ({
                     type: event.type, seq: event.seq,
                     ...(event.type === 'turn/end' && { reason: event.data.reason }),
                     ...(event.type === 'user/message' && { id: event.data.id, source: event.data.source.kind }),
                     ...(event.type === 'tool/result' && {
                       callId: event.data.message.toolCallId,
                       isError: event.data.message.isError,
                       code: event.data.error?.code,
                     }),
                   })) });
                   const anchor = events.findIndex(event =>
                     body.args.toolCallId
                       ? event.type === 'tool/result' && event.data.message.toolCallId === body.args.toolCallId &&
                         !event.data.message.isError
                       : event.type === 'user/message' && event.data.id === body.args.messageId,
                   );
                   if (anchor < 0) return Response.json({ value: null });
                   const suffix = events.slice(anchor + 1);
                   const boundary = suffix.findIndex(event =>
                     event.type === 'turn/start' || event.type === 'turn/end',
                   );
                   const terminal = suffix[boundary];
                   if (terminal?.type !== 'turn/end') return Response.json({ value: null });
                   const reply = suffix.slice(0, boundary).findLast(event =>
                     event.type === 'assistant/message' && !event.data.interrupted,
                   );
                   const start = events.findLastIndex((event, index) =>
                     index < anchor && event.type === 'turn/start',
                   );
                   const step = events.findIndex((event, index) =>
                     index > start && event.type === 'step/start',
                   );
                   const preStepCompaction =
                     body.args.readPreStepCompaction && start >= 0 && step >= 0
                       ? events.slice(start + 1, step)
                           .filter(event => ['compaction/start', 'compaction/summary', 'compaction/end'].includes(event.type))
                           .map(({ type, data }) => ({ type, id: data.compactionId, error: data.error ?? null }))
                       : undefined;
                   return Response.json({ value: {
                     reason: terminal.data.reason,
                     reply: reply?.data.message.content
                       .filter(block => block.type === 'text').map(block => block.text).join('') ?? null,
                     preStepCompaction,
                     ...(body.args.skillResults && { skillResults: events.slice(start + 1, anchor + boundary + 1)
                       .filter(event => event.type === 'tool/result')
                       .map(({ data }) => ({
                         callId: data.message.toolCallId,
                         isError: data.message.isError,
                         code: data.error?.code,
                       })) }),
                   } });
                 }
                 if (body.command === 'read-delegation-results') {
                   const items = body.args.items;
                   const lookup = await fetch(new URL('/v1/account-control', config.reverseOrigin), {
                     method: 'POST', signal,
                     headers: {
                       authorization: 'Bearer ' + config.egressCapability,
                       'x-allrice-account-control': config.secret,
                       'content-type': 'application/json',
                     },
                     body: JSON.stringify({
                       generation: config.host.generation, command: 'read-sessions',
                       args: { ids: [...new Set(items.map(({ id }) => id))] },
                     }),
                   });
                   if (!lookup.ok) throw Error('Fixture batch authority refused');
                   const { allowedIds, frozenIds } = await lookup.json();
                   const results = await Promise.all(items.map(async (item) => {
                     if (frozenIds.includes(item.id)) return { ok: false, error: 'unavailable' };
                     if (!allowedIds.includes(item.id)) return { ok: false, error: 'D_ENTRY_DELEGATION_DENIED' };
                     const journal = await readNativeDelegationJournal(ctx, item.id, signal);
                     return { ok: true, result: nativeDelegationResult(journal, item.messageId, item.requestId, item.forTeamReturn === true) };
                   }));
                   return Response.json({ value: { results } });
                 }
                 if (body.command === 'read-delegation-result')
                   return Response.json({
                     value: nativeDelegationResult(await readNativeDelegationJournal(ctx, id, signal), body.args.messageId, body.args.requestId, body.args.forTeamReturn === true),
                   });
                 if (body.command === 'fixture-session-workspace')
                   return Response.json({
                     value: ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(id))?.id,
                   });
                 if (${isolated.scheduleClock === true} && body.command === 'fixture-advance-schedule-clock')
                   return Response.json({ value: globalThis.advanceFixtureScheduleClock(body.args.scheduledAt) });
                 if (${isolated.timeContextRefreshMs !== undefined} && body.command === 'fixture-turn-facts') {
                   const { events } = await readNativeDelegationJournal(ctx, id, signal);
                   const turn = events.slice(events.findLastIndex(event => event.type === 'turn/start'));
                   return Response.json({ value: {
                     sources: turn.filter(event => event.type === 'user/message').map(event => event.data.source.kind),
                     tools: turn.filter(event => event.type === 'tool/call').map(event => event.data.name),
                     terminal: turn.findLast(event => event.type === 'turn/end')?.data.reason,
                   } });
                 }
                 if (${isolated.accountSubagentControl === true} && body.command === 'fixture-root-workspace') {
                   const workspace = await ctx.workspaceRegistry.create(${JSON.stringify(configuration.workdir)});
                   return Response.json({ value: workspace.id });
                 }
                 if (body.command === 'fixture-enroll') {
                   if (!config.employees.some(employee => employee.employeeInstanceId === id))
                     return new Response(null, {status: 403});
                   const cwd = join(${JSON.stringify(configuration.workdir)}, 'colleagues', id);
                   await mkdir(cwd, { recursive: true });
                   const workspace = await ctx.workspaceRegistry.create(cwd);
                   const attachment = { id: workspace.id, cwd: workspace.path };
                   enrolled.set(id, attachment);
                   return Response.json({ value: attachment });
                 }
                 if (body.command === 'ensure-preset') {
                   await sessions.ensurePreset(body.args.preset, signal);
                   return Response.json({ value: null });
                 }
                 if (body.command === 'create-session')
                   return Response.json({ value: await sessions.create(body.args) });
                 if (body.command === 'inspect-session')
                   return Response.json({
                     value: await sessions.inspect(id, body.args.workspaceId, signal),
                   });
                 if (body.command === 'select-blank-preset') {
                   await sessions.selectBlankPreset(id, body.args.preset, signal);
                   return Response.json({ value: null });
                 }
                 return new Response(null, {status: 404});
               },
             });
           }
           const vocational = ${Boolean(managedModel?.vocationalTools?.length)} &&
             createAccountVocationalTools(ctx, ${JSON.stringify(cliPath)}, lifetime.signal, async (agent, signal) => {
               if (${isolated.accountVocationalControl === true}) {
                 return readAccountGuestVocationalTools(config, lifetime.signal, agent.id, signal);
               }
               const response = await fetch(new URL('/fixture-vocational-grants', config.reverseOrigin), {
                 method: 'POST', body: JSON.stringify({ id: agent.id }), signal,
               });
               if (!response.ok) throw Error('Fixture unavailable');
               return (await response.json()).tools;
             });
           if (${Boolean(isolated.accountBrandMedia)}) {
             ({ joinContextSections } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-system-prompt')).href)}));
             const { z } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('zod')).href)});
             brandMedia = await createAccountGuestBrandMedia(ctx, config, lifetime.signal, () => brandOrigin, z);
           }
           const { admitMemoryTools, prepareTeamModelRequest, prepareSkillHistory, observeSkillLoadContext, recordSkillResource } = await installAccountEmployeeTools(ctx, {
             modules, plugins: config.plugins, lifetime: lifetime.signal,
             brandMedia, joinContextSections, antCollab, subagents,
             readToolTurn: id => readToolTurn?.(id) ?? 'other',
             appendSkillHistory: (session, record) => appendPluginRecord(session, skillHistoryRecord, record),
             ...((subagentDisclosure || ${isolated.accountBrandMedia === 'production-control'}) && {
               appendAccountHistory: (session, record) => appendPluginRecord(session, accountHistoryRecord, record),
               readRelayModelDisclosure: subagentDisclosure?.relay,
             }),
             webSearchEnabled: config.webSearchEnabled,
             ...(vocational && { vocational: vocational.registration }),
             linux: { async run() { throw Error('No Linux execution in the account startup fixture'); } },
             writes: {},
             async readCurrent(agent, signal) {
               if (${isolated.accountBrandMedia === 'production-control'}) {
                 // Use the production A2 read and verifier. The test launch
                 // declares a local workspace and the native standard preset.
                 const current = await readAccountGuestSessionBinding(config, lifetime.signal, agent.id, signal);
                 if (!current) throw Error('Missing current account session');
                 const workspace = enrolled.get(current.binding.employeeInstanceId);
                 assertNativeEmployeeAgent(ctx, agent, workspace
                   ? { ...current.binding, cwd: workspace.cwd }
                   : {
                       ...current.binding,
                       cwd: ${JSON.stringify(configuration.workdir)},
                       preset: { ...current.binding.preset, agentPreset: 'standard' },
                     });
                 return current;
               }
               return { binding: { nativeSessionId: agent.id }, revoked: lifetime.signal };
             },
           });
           if (goalEnabled) {
             if (typeof ctx.systemPrompt.section !== 'function' || ctx.tools.get('create_goal'))
               throw Error('Goal definition collection changed the account tool or prompt service');
           }
           ctx.provide('allriceAccountGuestReady', {
             ...(${Boolean(isolated.openManagedCarrier)} && {
               acceptManagedCarrier(offer) { return offer; },
             }),
             admitMemoryTools, prepareSkillHistory, observeSkillLoadContext, recordSkillResource, ...vocational?.tools, ...((vocational || subagents || brandMedia || ${isolated.nativeMemoryEnabled === true}) && {
               async prepareTeamModelRequest(request, isTeamCompaction, nativeSubagent, input) {
                 return (await prepareTeamModelRequest(request, isTeamCompaction, nativeSubagent, input)) ?? { request };
               },
             }),
             ...(antCollab && { pinTeamWritePreference: antCollab.pinWritePreference }),
             ...(subagents && { subagentChildEpoch: subagents.childEpoch }),
             ...(subagentDisclosure && {
               recordModelDisclosure: subagentDisclosure.record,
               readModelDisclosure: subagentDisclosure.read,
             }),
             ...(subagents && config.modelSelection && {
               async readModel(id, signal) {
                 const response = await fetch(new URL('/v1/account-control', config.reverseOrigin), {
                   method: 'POST',
                   signal: AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]),
                   headers: {
                     authorization: 'Bearer ' + config.egressCapability,
                     'x-allrice-account-control': config.secret,
                     'content-type': 'application/json',
                   },
                   body: JSON.stringify({ generation: config.host.generation, command: 'read-model', args: { id } }),
                 });
                 if (!response.ok) throw Error('Fixture model selection refused');
                 return response.json();
               },
             }),
             setAntProof(read, _busy, _children, _drain, readBrandMedia, toolTurn) {
               delegationOrigin = read;
               brandOrigin = readBrandMedia;
               readToolTurn = toolTurn;
               return () => {
                 delegationOrigin = undefined;
                 brandOrigin = undefined;
                 readToolTurn = undefined;
               };
             },
             ...(brandMedia && {
               prepareAccountModelHistory: (request, automationInputId) =>
                 brandMedia.prepare(request, joinContextSections, automationInputId),
               brandMediaSearchGrant: brandMedia.searchGrant,
             }),
           });
           return;
         }
         await ctx.plugin(createAccountShellExecutor(modules.shell, new AsyncLocalStorage(), {
           async run() { throw Error('No Linux execution in the account startup fixture'); },
         }, modules.HarnessError));
         // Match the single enrolled fixture employee without Linux provisioning.
         const employee = ${JSON.stringify(principalProfile)};
         ctx.provide('allriceAccountWorkspaceScope', {
           async permits(identity) {
             return Object.entries(employee).every(([key, value]) => identity[key] === value);
           },
         });
         ctx.provide('allriceAccountGuestReady', true);
       }`,
      { mode: 0o600 },
    );
  if (isolated?.nativeToolEvidenceProbe)
    await writeFile(toolEvidenceProbe, isolated.nativeToolEvidenceProbe, {
      mode: 0o600,
    });
  const tracePath = join(root, 'profile-patch-reads');
  const profileDirectory = join(dshHome, 'profiles/allrice-web');
  const profilePatch = join(
    profileDirectory,
    'node_modules/@allrice/dsh-web-composition/cordis.patch.yml',
  );
  const tracer = join(root, 'trace-profile-patch.mjs');
  const scheduleModule = isolated?.scheduleClock
    ? pathToFileURL(createRequire(cliPath).resolve('@deepseek-ai/dsh-schedule'))
        .href
    : undefined;
  if (isolateProfile) {
    // The extra loader entry keeps the real launcher before appReady, after
    // its actual owner entry has applied. No native profile bytes are replaced.
    await writeFile(
      bootGate,
      `
      import { appendFileSync, existsSync } from 'node:fs';
      export { inject } from ${JSON.stringify(
        pathToFileURL(
          join(
            dshHome,
            'native-web',
            managedModel || accountModel ? 'owner-with-model.mjs' : 'owner.mjs',
          ),
        ).href,
      )};
      export async function apply(ctx) {
        const { fiber: owner } = await new Promise(resolve => {
          const find = () => {
            const entry = [...ctx.loader.entries()].find(({ options }) =>
              options.id === 'allrice-native-web-owner');
            if (!entry?.fiber) return;
            off();
            resolve({ fiber: entry.fiber });
          };
          const off = ctx.on('internal/plugin', () => queueMicrotask(find));
          find();
        });
        await owner.await();
        if (owner.state !== 2) throw Error('Real owner did not reach Cordis ACTIVE before the startup gate');
        let ready = false;
        const off = ctx.appReady.onReady(() => { ready = true; });
        try {
          if (ready) throw Error('Expected gate before launcher appReady');
          const base = ${JSON.stringify(eventPrefix)} + '.' + process.pid;
          await new Promise(resolve => {
            const stop = () => {
              clearInterval(check);
              process.off('SIGTERM', stop);
              resolve();
            };
            const check = setInterval(() => {
              if (existsSync(base + '.release')) stop();
            }, 20);
            process.once('SIGTERM', stop);
            appendFileSync(base + '.events', 'before-app-ready\\n');
          });
          if (ready) throw Error('Launcher notified appReady while its loader was pending');
        } finally {
          off();
        }
      }
    `,
    );
    await writeFile(
      readerTrace,
      `
      import fs from 'node:fs';
      const open = fs.openSync;
      fs.openSync = function (filename, ...args) {
        if (filename !== process.argv[1]) return open(filename, ...args);
        let fd;
        try {
          fd = open(filename, ...args);
        } catch (error) {
          if (error.code === 'ENOENT') fs.appendFileSync(process.argv[3], 'reader-enoent\\n');
          throw error;
        }
        fs.appendFileSync(process.argv[3], 'reader-open\\n');
        return fd;
      };
    `,
    );
    const appBoot = pathToFileURL(
      createRequire(cliPath).resolve('@deepseek-ai/dsh-app-boot'),
    ).href;
    const anchor = resolve(dirname(cliPath), '../package.json');
    const removed = profilePatch + '.test-hidden';
    await rename(profilePatch, removed);
    try {
      const probe = await runCommand({
        executable: process.execPath,
        args: [
          '--input-type=module',
          '-e',
          `import { loadProfileDirectory } from ${JSON.stringify(appBoot)};
           const layer = loadProfileDirectory('dsh', ...process.argv.slice(1))
             .layers.find(({ packageName }) => packageName === '@allrice/dsh-web-composition');
           process.stdout.write(JSON.stringify(layer?.patchPaths ?? []));`,
          profileDirectory,
          anchor,
        ],
        env: {
          PATH: dirname(process.execPath),
          HOME: root,
          ...launch.command.env,
        },
        signal: AbortSignal.timeout(5000),
      });
      expect(JSON.parse(probe)).toEqual([]);
    } finally {
      await rename(removed, profilePatch);
    }
    await writeFile(
      tracer,
      `
      import fs from 'node:fs';
      import { Server } from 'node:http';
      import { syncBuiltinESMExports } from 'node:module';
      if (${scheduleModule !== undefined}) {
        const { getCallSites } = await import('node:util');
        const fromSchedule = () => getCallSites(3)[2]?.scriptName === ${JSON.stringify(scheduleModule)};
        let now = Date.now();
        let wake;
        // Drive only the locked Schedule module's clock and single wake timer.
        // Proxy forwarding keeps other callers' timers and promisifier intact.
        Date.now = new Proxy(Date.now, {
          apply(real, receiver, args) {
            return fromSchedule() ? now : Reflect.apply(real, receiver, args);
          },
        });
        globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
          apply(real, receiver, args) {
            if (!fromSchedule()) return Reflect.apply(real, receiver, args);
            if (wake) throw Error('Native schedule armed a second wake timer');
            const [callback, delay, ...rest] = args;
            const timer = { unref: () => timer };
            wake = { due: now + delay, timer, fire: () => callback(...rest) };
            return timer;
          },
        });
        globalThis.clearTimeout = new Proxy(globalThis.clearTimeout, {
          apply(real, receiver, args) {
            if (wake && wake.timer === args[0]) {
              wake = undefined;
              return;
            }
            return Reflect.apply(real, receiver, args);
          },
        });
        globalThis.advanceFixtureScheduleClock = (scheduledAt) => {
          const target = Date.parse(scheduledAt);
          if (!Number.isFinite(target)) throw Error('Expected a native schedule deadline');
          now = Math.max(now, target + 1);
          if (wake && wake.due <= now) {
            const { fire } = wake;
            wake = undefined;
            fire();
          }
          return now;
        };
      }
      const events = ${JSON.stringify(eventPrefix)} + '.' + process.pid + '.events';
      const mark = (event) => fs.appendFileSync(events, event + '\\n');
      const emit = Server.prototype.emit;
      Server.prototype.emit = function (event, ...args) {
        const [request, socket] = args;
        if (event === 'request' && request.method === 'GET') {
          const target = new URL(request.url, 'http://fixture');
          if (target.searchParams.has('token')) {
            if (target.pathname === '/connect') mark('api-login');
            if (target.pathname === '/') mark('index-login');
          }
        }
        if (event === 'upgrade' && request.url === '/api/remote.mux' &&
            !request.headers.cookie && !request.headers.authorization) {
          mark('mux-probe');
          if (${isolated.resetProbe === true}) { socket.destroy(); return true; }
        }
        return emit.call(this, event, ...args);
      };
      const read = fs.readFileSync;
      fs.readFileSync = function (file, ...args) {
        const value = read(file, ...args);
        if (typeof file === 'string' &&
            file.endsWith('/@allrice/dsh-web-composition/cordis.patch.yml')) {
          fs.appendFileSync(${JSON.stringify(tracePath)}, fs.realpathSync(file) + '\\n');
        }
        return value;
      };
      syncBuiltinESMExports();
    `,
    );
  }
  const startup = new AbortController(),
    lifetime = new AbortController();
  const diagnostics = new Set<string>();
  const vocationalStartup: string[] = [];
  const startupTraces = new Map<
    ReturnType<typeof spawn>,
    {
      eventsPath: string;
      releasePath: string;
      reads: number;
      receipts: number;
    }
  >();
  let authenticatedUrl: string | undefined;
  let kills = 0,
    waitSignal: AbortSignal | undefined,
    job!: PersonVmManagedJob,
    exited!: Promise<{ exitCode: number; timedOut: boolean }>,
    child!: ReturnType<typeof spawn>;
  function reportScheduleDiagnostic(line: string) {
    const warning = line.match(
      /\bschedule: (?:dispatch stopped:|reminders .+ were not acknowledged:).*/,
    );
    if (warning) isolated?.onScheduleDiagnostic?.(warning[0]);
  }
  const scope: PersonVmBootstrapScope = {
    binding,
    signal: startup.signal,
    assertCurrent: async () => {
      if (startup.signal.aborted) throw new PersonVmError('LEASE_LOST');
    },
    async launch(command) {
      child = spawn(
        process.execPath,
        [...(isolateProfile ? ['--import', tracer] : []), ...command.args],
        {
          cwd: root,
          env: {
            PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(
              delimiter,
            ),
            HOME: root,
            ...command.env,
            DO_NOT_TRACK: '1',
            NPM_CONFIG_OFFLINE: 'true',
          },
          stdio: ['ignore', captureStartup ? 'pipe' : 'ignore', 'pipe'],
        },
      );
      if (child.stderr) {
        const report = isolated?.onPublicationDiagnostic;
        const lines = createInterface({ input: child.stderr });
        lines.on('line', (line) => {
          const visible = stripVTControlCharacters(line);
          reportScheduleDiagnostic(visible);
          if (captureStartup && vocationalStartup.length < 40)
            vocationalStartup.push(visible.slice(0, 300));
          for (const code of visible.matchAll(/\bERR_[A-Z_]+\b/g))
            diagnostics.add(code[0]);
          for (const missing of visible.matchAll(
            /Cannot find (?:package|module) ['"]([@\w./-]+)['"]/g,
          ))
            diagnostics.add('missing ' + missing[1]);
          const startupFailure = visible.match(
            /cannot get required service "(?:tools|systemPrompt)" in inactive context|Account Goal startup flag does not match the fixture/,
          );
          if (startupFailure) diagnostics.add(startupFailure[0]);
          if (!visible.includes('Native web auth publication failed')) return;
          const safe = visible.match(
            /^Native web auth publication failed \[(readiness|model|workspace|mux|artifact)\/(FAILED|E[A-Z]+)\]$/,
          );
          if (safe) diagnostics.add(safe[0]);
          report?.(safe?.[0] ?? '<invalid auth diagnostic>');
        });
      }
      if (child.stdout && captureStartup) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          if (vocationalStartup.length < 40)
            vocationalStartup.push(
              stripVTControlCharacters(line).slice(0, 300),
            );
        });
      }
      exited = new Promise<{ exitCode: number; timedOut: boolean }>(
        (done, reject) => {
          child.once('error', reject);
          child.once('close', (code) =>
            done({ exitCode: code ?? 137, timedOut: false }),
          );
        },
      );
      const processHandle = child,
        processExit = exited;
      async function wait(signal: AbortSignal) {
        waitSignal ??= signal; // Observe the public managed wait's actual abort.
        signal.throwIfAborted();
        let abort!: () => void;
        try {
          return await Promise.race([
            processExit,
            new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener('abort', abort, { once: true });
            }),
          ]);
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      job = {
        binding,
        jobId: randomUUID(),
        wait,
        cancelAndWait: async (signal) => {
          kills++;
          processHandle.kill(isolateProfile ? 'SIGTERM' : 'SIGKILL');
          return wait(signal);
        },
      };
      cleanup.push(async () => {
        processHandle.kill('SIGKILL');
        await processExit;
      });
      if (isolateProfile) {
        const evidence = `${eventPrefix}.${processHandle.pid}`;
        const trace = {
          eventsPath: `${evidence}.events`,
          releasePath: `${evidence}.release`,
          reads: 0,
          receipts: 0,
        };
        await writeFile(trace.eventsPath, '', { flag: 'a' });
        startupTraces.set(processHandle, trace);
      }
      return job;
    },
    async readNativeWebAuth(request, active = startup.signal) {
      const file = nativeWebAuthArtifact(request);
      const trace = startupTraces.get(child);
      if (isolateProfile && !trace)
        throw Error('Native startup trace is unavailable');
      if (trace) trace.reads++;
      const cancelGate = new AbortController();
      const signal = AbortSignal.any([
        startup.signal,
        active,
        AbortSignal.timeout(request.timeoutMs),
        cancelGate.signal,
      ]);
      const read = runCommand({
        executable: process.execPath,
        args: [
          ...(trace ? ['--import', readerTrace] : []),
          '-e',
          NATIVE_WEB_AUTH_READER,
          file.path,
          String(file.maxBytes),
          ...(trace ? [trace.eventsPath] : []),
        ],
        env: { PATH: dirname(process.execPath), HOME: root },
        signal,
      });
      const release =
        trace &&
        releaseNativeStartup(
          trace.eventsPath,
          trace.releasePath,
          file.path,
          signal,
        );
      try {
        const [text] = await Promise.all([read, release]);
        const auth = parseNativeWebAuth(text, request);
        authenticatedUrl = auth.authenticatedUrl;
        if (trace) trace.receipts++;
        return auth;
      } finally {
        cancelGate.abort();
        await Promise.allSettled([read, release]);
      }
    },
  };
  const context: RequestContext = {
    requestId: randomUUID(),
    sessionId: isolated?.loginSessionId ?? randomUUID(),
    actor: { type: 'user', id: binding.personId },
    organizationId: binding.organizationId,
    workspaceId: principalProfile.workspaceId,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const current = vi.fn<PersonVmPort['assertCurrentBinding']>(async () => {});
  prepareScope?.(scope, lifetime);
  const owner = await openNativeWebOwner({
    account: isolated?.accountHost,
    scope,
    launch,
    context,
    vm: { assertCurrentBinding: current },
    lifetime: lifetime.signal,
    cleanupTimeoutMs: 5000,
    openManagedCarrier: isolated?.openManagedCarrier,
    beforePrompt,
  }).catch(async (error: unknown) => {
    if (!isolateProfile) throw error;
    const patchRead = await access(tracePath).then(
      () => true,
      () => false,
    );
    const checkpoints = await observeNativeStartup(child).then(
      ({ events }) => events.join(', '),
      () => 'unavailable',
    );
    throw new Error(
      `Isolated CLI startup failed (auth: ${Boolean(authenticatedUrl)}, patch: ${patchRead}, exit: ${child?.exitCode}, events: ${checkpoints}, signals: ${[...diagnostics].join(', ')})${vocationalStartup.length ? '\n' + vocationalStartup.join('\n') : ''}`,
      { cause: error },
    );
  });
  let expectedCloseFailure: unknown;
  cleanup.push(async () => {
    if (expectedCloseFailure === undefined) await owner.close();
    else await expect(owner.close()).rejects.toBe(expectedCloseFailure);
  });
  async function observeNativeStartup(processHandle: ReturnType<typeof spawn>) {
    const trace = startupTraces.get(processHandle);
    if (!trace) throw Error('Native startup trace is unavailable');
    return {
      reads: trace.reads,
      receipts: trace.receipts,
      events: (await readFile(trace.eventsPath, 'utf8')).trim().split('\n'),
    };
  }
  return {
    owner,
    scope,
    seal,
    launch,
    browserUrl() {
      if (!authenticatedUrl)
        throw Error('Isolated browser authentication unavailable');
      return authenticatedUrl;
    },
    async toolOutcomes() {
      return (await readFile(join(root, 'tool-outcomes.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    async observedProfilePatch() {
      return {
        expected: await realpath(profilePatch),
        actual: [
          ...new Set((await readFile(tracePath, 'utf8')).trim().split('\n')),
        ],
      };
    },
    expectCloseFailure(error: unknown) {
      expectedCloseFailure = error;
    },
    principalProfile,
    accountHost: configuration.account?.host,
    startup,
    lifetime,
    child,
    observeNativeStartup,
    nativeDiagnostics: () => [...vocationalStartup],
    async restartRetained(
      nextModel?: NativeWebModelAdapter,
      updated?: { employeeRevision: number; employeeInstructions: string },
    ) {
      if (child.exitCode === null && child.signalCode === null)
        throw Error('The original isolated Host must stop before restart');
      const next = launchOnTestHost(
        await prepareNativeWebLaunch(
          updated
            ? {
                ...configuration,
                employeeInstructions: updated.employeeInstructions,
                principalProfile: {
                  ...principalProfile,
                  employeeRevision: updated.employeeRevision,
                },
              }
            : configuration,
          binding,
          profile,
          undefined,
          nextModel,
        ),
      );
      await stage(next);
      const restarted = await openNativeWebOwner({
        account: isolated?.accountHost,
        scope,
        launch: next,
        context,
        vm: { assertCurrentBinding: current },
        lifetime: new AbortController().signal,
        cleanupTimeoutMs: 5000,
      });
      cleanup.push(() => restarted.close());
      return { owner: restarted, launch: next, child, exited };
    },
    current,
    context,
    exited,
    job,
    waitSignal: () => waitSignal!,
    kills: () => kills,
  };
}
