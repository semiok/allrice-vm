/** Dedicated PostgreSQL schema, real encrypted APFS, ext4 and Microsandbox
 * 0.7.16. The two DSH publishers are fixture releases and use local DSH
 * persistence for the saved session. No shared Dev service is opened. */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { descriptorOf } from '@deepseek-ai/dsh-storage-domain';
import { workspaceDomainSpec } from '@deepseek-ai/dsh-workspace';
import {
  dEntryEmployeeAgentPresetId,
  DSH_INSTALLED_DISTRIBUTION,
} from '@allrice/contracts';
import {
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  MicrosandboxPersonVm,
  createReadonlyVolumeResolver,
  readPersonVmWorkDiskFile,
} from '@allrice/person-vm';
import {
  retainedReadonlyMounts,
  verifyReadonlyDshDirectory,
} from '../../../../packages/person-vm/src/readonly-artifact.ts';
import { createDEntryCutoverGateStore } from '../../../../packages/database/src/d-entry-account-cutover.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from '../../../../packages/database/src/d-entry-employee-session.ts';
import { nativeRootDigest } from '../../../../packages/database/src/conversation/current-execution-binding.ts';
import { readDEntryNativeRetentionManifest } from '../../../../packages/database/src/d-entry-native-root.ts';
import * as client from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import {
  readNativeJournalContractHighWater,
  recordNativeJournalContract,
} from '../../../../packages/database/src/native-journal-contract-store.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import {
  authenticateSession,
  createSession,
} from '../../../../packages/database/src/identity.ts';
import { createEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import { createChatSession } from '../../../../packages/database/src/workspace/service.ts';
import { prepareServiceBuildManifest } from '../../../../packages/database/src/service-build-identity.ts';
import * as NativeArtifact from '../../src/harness/dsh-native-artifact.js';
import {
  applyPersonVmReleaseResign,
  captureNativeRetention,
  checkNativeReleaseCandidate,
  dEntrySourceImageIdentity,
  digestDEntryNativeStorage,
  inspectPersonVmReleaseRollback,
  planPersonVmReleaseResign,
  rollbackPersonVmReleaseResign,
  verifyActualVmStorage,
} from '../../src/harness/dsh-native-release-check.js';
import { createProductionLaunchProfiles } from '../../src/person-vm/production-launch-profile.js';
import { productionInputsFixture } from '../../src/person-vm/production-inputs.fixture.js';
import type { ProductionHostConfiguration } from '../../src/person-vm/production-config.js';

const oldGeneration = 'dsh-0.2.1-rc.2-687f282';
const { generation: newGeneration, version: newVersion } =
  DSH_INSTALLED_DISTRIBUTION;
const sealInputs = process.env.ALLRICE_MET309_RESIGN_SEALS;
const previousProviderPath =
  process.env.ALLRICE_MET309_RESIGN_PREVIOUS_PROVIDER;
const ext4Tools = process.env.ALLRICE_MET309_EXT4_TOOLS;
const nativeTools = process.env.ALLRICE_MET309_RESIGN_MSB_DIR;
const manual = 'manual:ALLRICE_MET309_RESIGN_MSB_DIR';
const enabled =
  process.platform === 'darwin' &&
  !!ext4Tools &&
  !!nativeTools &&
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1';
const exec = promisify(execFile);
const hash = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');
const digest = (bytes: Buffer | string) => 'sha256:' + hash(bytes);
const image =
  'docker.io/library/node@sha256:af0bb4bf5b7318e3269417a7684a9e116c3c22eaf05382578b0d0d33de597ad2';
const nextImage =
  'docker.io/library/node@sha256:ac64809a8efb131e69ba488389d48cabac18d0256faf8348d39636db85cda903';
const guestCli = 'node_modules/@deepseek-ai/dsh/lib/bin.js';
const primary = {
  artifactId: digest('approved candidate Worker'),
  generation: newGeneration,
};
const entrypoint = join(
  import.meta.dirname,
  '../../dsh/allrice-jsonrpc-runtime.mjs',
);

type NativeConfiguration = ProductionHostConfiguration['native'];
type PublishedGuest = Required<
  Pick<
    NativeConfiguration,
    | 'image'
    | 'readonlyDshDirectory'
    | 'readonlyDshRuntimeDisk'
    | 'publicImageCache'
  >
>;

async function readSealedGuest(
  sealed: PublishedGuest,
  base: string,
  version: string,
  signal: AbortSignal,
) {
  expect(sealed.image).toBe(base);
  const directory = sealed.readonlyDshDirectory;
  await verifyReadonlyDshDirectory(directory, base, signal, version);
  return {
    directory,
    runtimeDisk: sealed.readonlyDshRuntimeDisk,
    publicImageCache: sealed.publicImageCache,
  };
}

async function sealBuild(
  root: string,
  configuration: ProductionHostConfiguration,
  previous = false,
) {
  const release = {
    root,
    sourceSha: (previous ? 'c' : 'a').repeat(40),
    sourceTree: 'b'.repeat(40),
  };
  const files = {
    'scripts/dev-release/verify-native-retention.mjs': '',
    'apps/web/.next/BUILD_ID': 'fixture',
    'apps/web/.next/static/fake': '',
    'apps/web/.next/server/fake': '',
    'apps/web/server.mjs': '',
    'apps/web/server/fake': '',
    'apps/web/package.json': '{"name":"@allrice/web"}',
    'apps/worker/dist/index.js': '',
    'apps/worker/package.json': JSON.stringify({
      name: '@allrice/worker',
      dependencies: { '@allrice/contracts': 'workspace:*' },
    }),
    'packages/contracts/package.json':
      '{"name":"@allrice/contracts","main":"./dist/native-journal-contract.js"}',
    'packages/contracts/dist/native-journal-contract.js': `export const NATIVE_JOURNAL_CONTRACT = { current: ${previous ? 1 : 2}, readsFrom: 1 };\n`,
    'apps/worker/dsh/distribution.json': JSON.stringify({
      installedGeneration: previous ? oldGeneration : newGeneration,
      generations: [
        {
          generation: previous ? oldGeneration : newGeneration,
          version: previous ? '0.2.1-rc.2' : newVersion,
        },
      ],
    }),
    'apps/worker/dsh/compatibility.json': '{}',
    'apps/worker/dsh/patch-ledger.json': '{}',
    'apps/worker/dsh/upstream.json': '{}',
    'packages/fake/package.json': '{"name":"@allrice/fixture"}',
    'patches/fake': '',
    'package.json': '{"name":"fixture"}',
    'pnpm-lock.yaml': '',
    'pnpm-workspace.yaml': '',
    '.local/person-vm-host.json': JSON.stringify({
      ...configuration,
      employeePortSlots: 5,
    }),
  };
  for (const [relative, text] of Object.entries(files)) {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { mode: 0o600 });
  }
  const contractsLink = join(
    root,
    'apps/worker/node_modules/@allrice/contracts',
  );
  await mkdir(dirname(contractsLink), { recursive: true });
  await symlink(join(root, 'packages/contracts'), contractsLink);
  const manifest = await prepareServiceBuildManifest(release);
  await writeFile(
    join(root, '.local/dev-build-identity.json'),
    JSON.stringify(manifest),
  );
  return release;
}

for (const lane of ['legacy', 'account'] as const) {
  // The Account lane checks both encrypted disks and uses the real provider
  // for each boot. Keep time for detach and resource cleanup after the rehearsal.
  const rehearsalTimeoutMs = lane === 'account' ? 1_920_000 : 1_380_000;
  it.skipIf(!enabled)(
    'switches and rolls back the actual encrypted ' + lane + ' Person VM',
    {
      tags: ['platform:macos', 'manual:ALLRICE_MET309_EXT4_TOOLS', manual],
      timeout: rehearsalTimeoutMs + (lane === 'account' ? 60_000 : 30_000),
    },
    async () => {
      const dbFixture = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
      });
      const originalArgv = process.argv;
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'resign-rehearsal-')),
      );
      const short = await mkdtemp('/tmp/r');
      const input = await productionInputsFixture(
        await mkdtemp(join(root, 'inputs-')),
      );
      const sql = dbFixture.db;
      const vmId = '0' + randomUUID().slice(1);
      const disk = { vmId, tier: 'warm' as const };
      const diskRoot = join(root, 'disks');
      const keyRoot = join(root, 'keys');
      const capacityGiB = 16;
      await mkdir(diskRoot, { mode: 0o700 });
      const disks = new ApfsPersonVmDisk({
        root: diskRoot,
        keys: new FilePersonVmKeyStore(keyRoot),
        capacityGiB,
      });
      const signal = AbortSignal.timeout(rehearsalTimeoutMs);
      const debugfs = join(ext4Tools!, 'debugfs');
      const msb = join(nativeTools!, 'msb');
      const libkrunfw = join(nativeTools!, 'libkrunfw.5.dylib');
      const agentd = join(nativeTools!, 'agentd');
      const sandbox = 'allrice-' + vmId;
      let mount: string | undefined;
      let nativeMayBeRunning = false;
      const runAt = async (
        activeVm: string,
        mounted: string,
        args: string[],
        active = signal,
      ) =>
        (
          await exec(msb, args, {
            signal: active,
            env: {
              HOME: join(mounted, 'host-home'),
              PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
              MSB_HOME: join(short, activeVm),
              MSB_CONFIG_PATH: join(mounted, 'msb-config.json'),
            },
          })
        ).stdout;
      const run = (args: string[], active = signal) =>
        runAt(vmId, mount!, args, active);
      const createExt4 = async (path: string, payload: string) => {
        await exec(
          join(ext4Tools!, 'mke2fs'),
          ['-q', '-F', '-t', 'ext4', '-d', payload, path, '16384'],
          { signal },
        );
      };
      const source = disks.poolFiles(disk).image;
      const originalMount = join(diskRoot, 'mounts', vmId);
      try {
        vi.spyOn(client, 'getDatabase').mockReturnValue(sql);
        vi.stubEnv('ALLRICE_DSH_RUNTIME_ROOT', join(root, 'runtime'));
        vi.stubEnv('ALLRICE_EXECUTION_ROOT', join(root, 'executions'));
        const fixture = await createRunAuthorityFixture(sql, {
          configure: false,
        });
        await sql`update allrice_chat_sessions set archived_at=now() where id=${fixture.session}`;
        const login = await createSession(fixture.user);
        const context = (await authenticateSession(login.token, {
          organizationId: fixture.org,
          workspaceId: fixture.workspace,
        }))!;
        const employee = await createEmployeeInstance(context, {
          expectedOwnerId: fixture.user,
          workspaceId: fixture.workspace,
          requestId: randomUUID(),
          profile: { name: 'Resign rehearsal' },
        });
        const thread = await createChatSession(
          context,
          {
            workspaceId: fixture.workspace,
            employeeInstanceId: employee.id,
            title: 'Retained session',
          },
          { executionGeneration: '4.0' },
        );
        const binding = {
          vmId,
          organizationId: fixture.org,
          personId: fixture.user,
          instanceId: randomUUID(),
          leaseEpoch: 1,
        };
        const target = {
          vmId,
          organizationId: fixture.org,
          personId: fixture.user,
          workspaceId: fixture.workspace,
          threadId: thread.id,
          employeeInstanceId: employee.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + employee.id,
        };
        const nativeSessionId = randomUUID();
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            employee.id,
            employee.revision,
            employee.source.employeeVersionId,
          ),
          employeeRevision: employee.revision,
          employeeVersionId: employee.source.employeeVersionId,
        };
        if (!sealInputs)
          throw Error(
            'ALLRICE_MET309_RESIGN_SEALS must name the verified original and candidate Guest inputs',
          );
        const inputs = JSON.parse(await readFile(sealInputs, 'utf8')) as {
          previous: PublishedGuest;
          candidate: PublishedGuest;
          accountProbe: { path: string; sha256: string };
        };
        const original = await readSealedGuest(
          inputs.previous,
          image,
          '0.2.1-rc.2',
          signal,
        );
        const candidate = await readSealedGuest(
          inputs.candidate,
          nextImage,
          newVersion,
          signal,
        );
        const old = original.directory;
        const next = candidate.directory;
        if (!previousProviderPath)
          throw Error(
            'ALLRICE_MET309_RESIGN_PREVIOUS_PROVIDER must name the built RC.2 Person VM package entry',
          );
        const previousProviderEntry = await realpath(previousProviderPath);
        // Resolve the previous build with Node's loader. Vitest's aliases
        // otherwise replace the RC.2 package's dependencies with RC.4 sources.
        const requirePrevious = createRequire(previousProviderEntry);
        const previousDistribution = requirePrevious('@allrice/contracts');
        expect(previousDistribution.DSH_INSTALLED_DISTRIBUTION.generation).toBe(
          oldGeneration,
        );
        const { MicrosandboxPersonVm: PreviousPersonVm } = requirePrevious(
          previousProviderEntry,
        ) as { MicrosandboxPersonVm: typeof MicrosandboxPersonVm };
        const birth = {
          birthGeneration: oldGeneration,
          artifactId: 'sha256:' + old.artifactSha256,
        };
        await sql`insert into person_virtual_machines
          (vm_id,person_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch)
          values (${vmId},${fixture.user},${fixture.org},'stopped','warm',true,${binding.instanceId},1)`;
        if (lane === 'account') {
          await sql.begin(async (tx) => {
            expect(
              await claimDEntryEmployeeSessionRoot(tx, target, {
                ...preset,
                instructions: 'Preserved fixture instructions',
              }),
            ).toBeTruthy();
            await pinDEntryEmployeeSession(tx, {
              ...target,
              preset,
              nativeSessionId,
              parentNativeSessionId: null,
            });
          });
          const cutover = createDEntryCutoverGateStore(sql);
          await cutover.freeze({
            cutoverId: randomUUID(),
            generation: '41',
            fence: randomUUID(),
            plan: 'a'.repeat(64),
          });
        } else {
          await pinLegacy(binding, target, preset, nativeSessionId);
        }
        async function pinLegacy(
          owner: typeof binding,
          identity: typeof target,
          version: typeof preset,
          sessionId: string,
        ) {
          const claim = {
            schemaVersion: 1,
            identity: {
              organizationId: owner.organizationId,
              personId: owner.personId,
              workspaceId: identity.workspaceId,
              threadId: identity.threadId,
              employeeInstanceId: identity.employeeInstanceId,
              employeeRevision: version.employeeRevision,
              employeeVersionId: version.employeeVersionId,
            },
            host: {
              binding: owner,
              bindingRef: 'retained-host',
              rosterDigest: 'retained-roster',
            },
            operationId: randomUUID(),
            releaseRevision: 'original',
            birthArtifact: birth,
          };
          await sql`update allrice_chat_sessions set d_entry_native_root_claim=${sql.json(claim)}
            where id=${identity.threadId}`;
          await sql`update allrice_chat_sessions set d_entry_native_root=${sql.json({ ...claim, nativeSessionId: sessionId })}
            where id=${identity.threadId}`;
        }
        const readBirth = () =>
          lane === 'account'
            ? sql`select birth_artifact, xmin::text from allrice_d_entry_employee_sessions where vm_id=${vmId}`
            : sql`select d_entry_native_root->'birthArtifact' as birth_artifact,xmin::text from allrice_chat_sessions where id=${thread.id}`;
        const storedBirth = await readBirth();
        expect(storedBirth).toMatchObject([
          { birth_artifact: lane === 'account' ? null : birth },
        ]);

        const captureRoot = join(root, 'capture', vmId);
        const home =
          lane === 'account'
            ? '/.allrice-host-private/dsh'
            : '/work/.allrice/employees/' + employee.id + '/dsh';
        const captured = join(
          captureRoot,
          'work',
          lane === 'account'
            ? '/.allrice-host-private/dsh'
            : home.slice('/work/'.length),
        );
        const sessions = join(captured, 'sessions');
        async function seedJournal(
          directory: string,
          id: string,
          cwd: string,
          agentPreset: string,
        ) {
          await mkdir(directory, { recursive: true });
          const ctx = new Context();
          try {
            await ctx.plugin(persistence, { root: directory }).await();
            const store = ctx.get('sessionPersistence') as SessionPersistence;
            await using writer = await store.create({
              id: SessionId(id),
              cwd,
              agentPreset,
              version: SESSION_FORMAT_VERSION,
              createdAt: Date.now(),
              isSeeded: false,
            });
            await writer.append([
              {
                type: 'agent/inbox/spliced',
                data: {
                  target: 'next-turn',
                  start: 0,
                  inserted: [
                    createUserMessage({
                      content: [
                        { type: 'text', text: 'Retained before the release' },
                      ],
                      source: { kind: 'user' },
                    }),
                  ],
                },
                seq: SessionSeq(0),
                time: Date.now(),
              },
            ]);
            await writer.flush();
          } finally {
            await ctx.fiber.dispose();
          }
        }
        await seedJournal(
          sessions,
          nativeSessionId,
          target.cwd,
          preset.agentPreset,
        );
        const workspace =
          lane === 'account'
            ? join(captured, 'storages/workspace.json')
            : undefined;
        if (workspace) {
          const fromDsh = createRequire(entrypoint);
          const fromBase = createRequire(
            fromDsh.resolve('@deepseek-ai/dsh-base/package.json'),
          );
          const { JsonStorageBackend } = await import(
            pathToFileURL(fromBase.resolve('@deepseek-ai/dsh-storage-json'))
              .href
          );
          const local = new JsonStorageBackend(dirname(workspace));
          try {
            const unit = await local.kv.open(descriptorOf(workspaceDomainSpec));
            await unit.setGlobal({
              initialized: true,
              workspaceIds: [target.nativeWorkspaceId],
              archivedSessionIds: [],
            });
            const time = new Date().toISOString();
            await unit.putRecord('workspaces', target.nativeWorkspaceId, {
              path: target.cwd,
              title: 'Workspace',
              sessionIds: [nativeSessionId],
              createdAt: time,
              updatedAt: time,
            });
          } finally {
            await local.close();
          }
        }

        const { configuration } = input.loaded;
        configuration.disk = { root: diskRoot, keyRoot, capacityGiB };
        const memoryMiB = configuration.memory.policy.physicalBytes / 1024 ** 2;
        const native = configuration.native;
        Object.assign(native, {
          binary: msb,
          libkrunfw,
          agentd,
          image: nextImage,
          socketRoot: short,
          rootDiskGiB: 4,
          artifactChecksums: {
            binary: digest(await readFile(msb)),
            libkrunfw: digest(await readFile(libkrunfw)),
            agentd: digest(await readFile(agentd)),
          },
          readonlyDshDirectory: next,
          readonlyDshRuntimeDisk: candidate.runtimeDisk,
          publicImageCache: candidate.publicImageCache,
        });
        configuration.web.cliPath = join(next.guestDirectory, guestCli);
        const originalNative = {
          ...native,
          image,
          readonlyDshDirectory: old,
          readonlyDshRuntimeDisk: original.runtimeDisk,
          publicImageCache: original.publicImageCache,
        };
        const oldProvider = new MicrosandboxPersonVm({
          ...originalNative,
          publicImageCache: undefined,
          memoryMiB,
        });
        await disks.create(disk, signal);
        mount = await disks.attach(disk, signal);
        await oldProvider.prepare(binding, mount, signal);

        const controls = native.readonlyCommandMemoryDirectory;
        type LaunchSeal = Omit<
          Awaited<ReturnType<ReturnType<typeof createReadonlyVolumeResolver>>>,
          'workDisk'
        > & {
          workDisk: {
            hostPath: string;
            inode: string;
            accountImage: { volumeUuid: string; inode: string };
          };
        };
        let launchSeal: LaunchSeal | undefined;
        if (lane === 'account') {
          const artifacts = join(root, 'account-artifacts');
          const empty = join(root, 'empty');
          await mkdir(empty);
          if (!inputs.accountProbe)
            throw Error('The verified Account mount-probe volume is required');
          const { sha256: probeSha256 } = inputs.accountProbe;
          const probe = await readFile(inputs.accountProbe.path);
          expect(hash(probe)).toBe(probeSha256);
          const probeParent = join(artifacts, '.mount-probe', probeSha256);
          await mkdir(probeParent, { recursive: true });
          await writeFile(join(probeParent, 'volume.ext4'), probe, {
            mode: 0o444,
          });
          const templatePath = join(artifacts, 'empty-work.ext4');
          await createExt4(templatePath, empty);
          await chmod(templatePath, 0o444);
          const workPath = join(mount, 'work-4.1.ext4');
          await createExt4(workPath, join(captureRoot, 'work'));
          await chmod(workPath, 0o600);
          native.accountLaunch = {
            artifactRoot: artifacts,
            probeSha256,
            workTemplate: {
              path: templatePath,
              sha256: hash(await readFile(templatePath)),
            },
            imageProof: JSON.parse(
              await readFile(join(nativeTools!, 'image-proof.json'), 'utf8'),
            ),
          };
          launchSeal = await accountSeal(disk, mount);
        }

        async function accountSeal(
          ref: typeof disk,
          attached: string,
        ): Promise<LaunchSeal> {
          const launch = native.accountLaunch!;
          const profile = createProductionLaunchProfiles(
            image,
            memoryMiB,
          ).platform;
          const measured = await readPersonVmWorkDiskFile(attached, signal);
          const mounted = await disks.inspectMount(ref, signal);
          if (mounted.state !== 'attached' || !mounted.imageReceipt)
            throw Error('missing custody');
          return {
            ...(await createReadonlyVolumeResolver(
              launch.artifactRoot,
              launch.probeSha256,
            )(profile, signal)),
            workDisk: {
              hostPath: measured.hostPath,
              inode: measured.inode,
              accountImage: {
                volumeUuid: mounted.imageReceipt.volumeUuid,
                inode: mounted.image.inode,
              },
            },
          };
        }
        const oldSeal = {
          version: launchSeal ? 3 : 2,
          vmId,
          personId: binding.personId,
          ...old,
          descriptorSha256: old.sealedManifestSha256,
          runtimeDiskPath: original.runtimeDisk.diskPath,
          runtimeDiskSha256: original.runtimeDisk.diskSha256,
          runtimeCandidatePath: original.runtimeDisk.candidatePath,
          runtimeCandidateSha256: original.runtimeDisk.candidateSha256,
          ...(launchSeal && {
            organizationId: binding.organizationId,
            launch: launchSeal,
          }),
          commandMemorySha256: controls.sha256,
        };
        const oldBytes = Buffer.from(JSON.stringify(oldSeal, null, 2) + '\n');
        const referenceRelative = 'microsandbox/allrice-readonly-dsh.json';
        await writeFile(join(mount, referenceRelative), oldBytes, {
          mode: 0o600,
        });
        async function createGuest(
          owner: typeof binding,
          mounted: string,
          seal: unknown,
          send: typeof run,
        ) {
          const mountFlags = retainedReadonlyMounts(
            seal,
            controls.hostDirectory,
          ).flatMap(({ type, host, guest, options }) =>
            type === 'DiskImage'
              ? [
                  '--mount-disk',
                  `${host}:${guest}:format=raw,fstype=ext4,${options.readonly ? 'ro' : 'rw'}${options.nodev ? ',nodev' : ''}${options.nosuid ? ',nosuid' : ''}`,
                ]
              : ['--mount-dir', `${host}:${guest}:ro`],
          );
          const cache = join(mounted, 'microsandbox/cache');
          await cp(original.publicImageCache.directory, cache, {
            recursive: true,
          });
          const layers = [
            'manifests',
            'layers',
            'flat',
            'flat/refs',
            'flat/blobs',
          ];
          for (const subdirectory of ['.', ...layers])
            await chmod(join(cache, subdirectory), 0o700);
          await rm(join(cache, 'manifest.json'));
          for (const subdirectory of layers)
            for (const entry of await readdir(join(cache, subdirectory), {
              withFileTypes: true,
            }))
              if (entry.isFile())
                await chmod(join(cache, subdirectory, entry.name), 0o600);
          const socket = createServer();
          await new Promise<void>((resolve, reject) => {
            socket.once('error', reject);
            socket.listen(0, '127.0.0.1', resolve);
          });
          const address = socket.address();
          if (!address || typeof address === 'string')
            throw Error('no test port');
          const hostPort = address.port;
          await new Promise<void>((resolve, reject) =>
            socket.close((error) => (error ? reject(error) : resolve())),
          );
          const guestPort = 45279;
          const endpointPath = join(
            mounted,
            'microsandbox/allrice-native-web-endpoints.json',
          );
          const endpointBytes = JSON.stringify({
            vmId: owner.vmId,
            personId: owner.personId,
            organizationId: owner.organizationId,
            version: 2,
            endpoints: [],
            slots: [{ hostPort, guestPort }],
            digest: digest(
              JSON.stringify({
                personId: owner.personId,
                organizationId: owner.organizationId,
                entries: [],
              }),
            ),
          });
          await writeFile(endpointPath, endpointBytes, { mode: 0o600 });
          await send([
            'create',
            image,
            '--name',
            'allrice-' + owner.vmId,
            '--memory',
            memoryMiB + 'M',
            '--max-memory',
            memoryMiB + 'M',
            '--cpus',
            '2',
            '--max-cpus',
            '2',
            '--root-disk',
            'flat:4G,clone=auto',
            '--pull',
            'never',
            '--net-default',
            'deny',
            '--net-rule',
            'allow:ingress@127.0.0.1/32:tcp:' + guestPort,
            '-p',
            `127.0.0.1:${hostPort}:${guestPort}`,
            ...mountFlags,
          ]);
        }
        nativeMayBeRunning = true;
        await createGuest(binding, mount, oldSeal, run);
        if (lane === 'legacy') {
          await run([
            'exec',
            sandbox,
            '--workdir',
            '/',
            '--',
            'mkdir',
            '-p',
            home + '/sessions',
          ]);
        }
        await run(['exec', sandbox, '--workdir', '/', '--', 'sync']);
        await run(['stop', sandbox]);
        nativeMayBeRunning = false;
        function legacyRaw(mounted: string, nativeName: string) {
          return join(
            mounted,
            'microsandbox/sandboxes',
            nativeName,
            'rootfs.raw',
          );
        }
        async function importJournals(
          flat: string,
          directory: string,
          guest: string,
          replace = false,
        ) {
          for (const entry of await readdir(directory, {
            withFileTypes: true,
          })) {
            const from = join(directory, entry.name);
            const to = join(guest, entry.name);
            if (entry.isDirectory()) {
              if (!replace)
                await exec(debugfs, ['-w', '-R', 'mkdir ' + to, flat], {
                  signal,
                });
              await importJournals(flat, from, to, replace);
            } else {
              if (replace)
                await exec(debugfs, ['-w', '-R', 'rm ' + to, flat], { signal });
              await exec(
                debugfs,
                ['-w', '-R', 'write ' + from + ' ' + to, flat],
                { signal },
              );
            }
          }
        }
        if (lane === 'legacy')
          await importJournals(
            legacyRaw(mount, sandbox),
            sessions,
            home + '/sessions',
          );
        await expect(
          disks.withResignMount(disk, randomUUID(), true, signal, async () => {
            throw Error('occupied mount reached the write callback');
          }),
        ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        expect((await disks.inspectMount(disk, signal)).state).toBe('attached');
        expect(await readFile(join(mount, referenceRelative))).toEqual(
          oldBytes,
        );
        await disks.detach(disk, signal);
        mount = undefined;

        const captureSeal = join(captureRoot, referenceRelative);
        await mkdir(dirname(captureSeal), { recursive: true });
        await writeFile(captureSeal, oldBytes);
        const nativeStorageDigests = {
          [vmId +
          (lane === 'account' ? '/account' : '/employee/' + employee.id)]:
            await digestDEntryNativeStorage(sessions, workspace),
        };
        const manifestPath = join(dirname(captureRoot), 'manifest.json');
        let recoveredBirths: {
          originDigest: string;
          birthGeneration: string;
          artifactId: string;
          vmReferenceDigest: string;
        }[] = [];
        async function capture() {
          const snapshot = {
            vmId,
            personId: binding.personId,
            organizationId: binding.organizationId,
            referenceDigest: digest(oldBytes),
            sourceImage: await dEntrySourceImageIdentity(source),
            ...(launchSeal && {
              workDiskDigest: nativeRootDigest(launchSeal.workDisk),
            }),
            nativeStorageDigests,
            recoveredBirths,
          };
          const json = JSON.stringify({ schemaVersion: 1, vms: [snapshot] });
          await writeFile(manifestPath, json);
          return {
            snapshot,
            receipt: { path: manifestPath, sha256: digest(json) },
            inventory: readDEntryNativeRetentionManifest(
              manifestPath,
              digest(json),
            ),
          };
        }
        const release = await sealBuild(join(root, 'release'), configuration);
        const previous = await sealBuild(
          join(root, 'previous'),
          {
            ...configuration,
            native: {
              ...native,
              ...originalNative,
              accountLaunch: native.accountLaunch,
            },
            web: {
              ...configuration.web,
              cliPath: join(old.guestDirectory, guestCli),
            },
          },
          true,
        );
        process.argv = [
          originalArgv[0]!,
          join(release.root, 'scripts/dev-release/verify-native-retention.mjs'),
        ];
        const controlArtifact = {
          ...primary,
          root: release.root,
          content: { schemaVersion: 2 as const, packages: [], files: [] },
        };
        const control = vi
          .spyOn(NativeArtifact, 'currentDshNativeControlArtifact')
          .mockReturnValue(controlArtifact);
        vi.spyOn(NativeArtifact, 'currentDshNativeLaunch').mockReturnValue({
          ...primary,
          version: newVersion,
          command: process.execPath,
          args: [entrypoint],
          profile: '',
        });
        if (lane === 'account') {
          const output = await mkdtemp(join(root, 'official-capture-'));
          const capture = await captureNativeRetention({
            source: previous,
            generation: oldGeneration,
            output,
            sql,
            ext4Reader: debugfs,
          });
          const manifest = JSON.parse(await readFile(capture.path, 'utf8'));
          expect(manifest.vms).toHaveLength(1);
          recoveredBirths = manifest.vms[0].recoveredBirths;
          expect(recoveredBirths).toEqual([expect.objectContaining(birth)]);
          expect(await readFile(capture.path + '.sha256', 'utf8')).toContain(
            capture.sha256.slice(7),
          );
          expect(manifest.vms[0].nativeStorageDigests).toEqual(
            nativeStorageDigests,
          );
          await cp(join(output, vmId, 'birth'), join(captureRoot, 'birth'), {
            recursive: true,
          });
        }
        const {
          snapshot,
          inventory,
          receipt: approvedCapture,
        } = await capture();
        const options = {
          release,
          previous,
          sql,
          dEntryRetention: inventory,
          ext4Reader: debugfs,
          operationId: randomUUID(),
          previousGeneration: oldGeneration,
        };
        const inspectSeal = () =>
          disks.withReleaseReadOnlyMount(disk, signal, (attached) =>
            readFile(join(attached, referenceRelative)),
          );
        for (const phase of ['pre-stop', 'stopped'] as const) {
          await expect(
            checkNativeReleaseCandidate(primary, { ...options, phase }),
          ).rejects.toThrow('vm_guest_artifact_identity');
        }
        await expect(
          planPersonVmReleaseResign(primary, {
            ...options,
            previousGeneration: 'dsh-0.4.0-4444444',
          }),
        ).rejects.toThrow('DSH_NATIVE_RESIGN_GENERATION');
        const planned = planPersonVmReleaseResign(primary, options);
        if (!launchSeal) {
          await expect(planned).rejects.toThrow('vm_resign_system_disk_layout');
          expect(await inspectSeal()).toEqual(oldBytes);
          expect(await readBirth()).toEqual(storedBirth);
          await disks.verifyOffline(disk, signal);
          return;
        }
        await expect(planned).resolves.toMatchObject({
          dEntry: { verified: 1 },
        });
        {
          const mismatched = await sealBuild(join(root, 'wrong-candidate'), {
            ...configuration,
            disk: { ...configuration.disk, keyRoot: join(root, 'wrong-keys') },
          });
          const normalArgv = process.argv;
          try {
            process.argv = [
              normalArgv[0]!,
              join(
                mismatched.root,
                'scripts/dev-release/verify-native-retention.mjs',
              ),
            ];
            control.mockReturnValue({
              ...controlArtifact,
              root: mismatched.root,
            });
            const wrongOptions = { ...options, release: mismatched };
            await expect(
              planPersonVmReleaseResign(primary, wrongOptions),
            ).rejects.toThrow('DSH_NATIVE_RESIGN_PREVIOUS_HOST');
            await expect(
              rollbackPersonVmReleaseResign({
                ...wrongOptions,
                rollbackReadOnly: true,
              }),
            ).resolves.toEqual([]);
            expect(await dEntrySourceImageIdentity(source)).toEqual(
              snapshot.sourceImage,
            );
            expect(await inspectSeal()).toEqual(oldBytes);
          } finally {
            process.argv = normalArgv;
            control.mockReturnValue(controlArtifact);
          }
          await sql.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${'person-vm:' + binding.personId},0))`;
            await expect(
              applyPersonVmReleaseResign(primary, options),
            ).rejects.toThrow('DSH_NATIVE_RESIGN_VM_LEASE_BUSY');
            await disks.verifyOffline(disk, signal);
          });
        }

        await sql`update person_virtual_machines set phase='running', egress_receipt='{}'::jsonb where vm_id=${vmId}`;
        await expect(
          applyPersonVmReleaseResign(primary, options),
        ).rejects.toThrow('DSH_NATIVE_RESIGN_WRITER_NOT_CLOSED');
        await sql`update person_virtual_machines set phase='stopped', egress_receipt=null where vm_id=${vmId}`;
        expect(await inspectSeal()).toEqual(oldBytes);
        await expect(
          planPersonVmReleaseResign(primary, {
            ...options,
            dEntryRetention: new Map(),
          }),
        ).rejects.toThrow('DSH_NATIVE_RESIGN_VM_CAPTURE_MISSING');
        if (lane === 'account') {
          const wrongWork = new Map(inventory);
          wrongWork.set(vmId, {
            ...inventory!.get(vmId)!,
            workDiskDigest: digest('wrong custody'),
          });
          await expect(
            applyPersonVmReleaseResign(primary, {
              ...options,
              dEntryRetention: wrongWork,
            }),
          ).rejects.toThrow('vm_work_disk_identity');
          expect(await inspectSeal()).toEqual(oldBytes);
        }
        const changedSeal = await sealBuild(
          join(root, 'unverified-candidate'),
          {
            ...configuration,
            native: {
              ...native,
              readonlyDshDirectory: {
                ...next,
                sealedManifestSha256: hash('unverified descriptor'),
              },
            },
          },
        );
        const safeArguments = process.argv;
        try {
          process.argv = [
            safeArguments[0]!,
            join(
              changedSeal.root,
              'scripts/dev-release/verify-native-retention.mjs',
            ),
          ];
          control.mockReturnValue({
            ...controlArtifact,
            root: changedSeal.root,
          });
          await expect(
            applyPersonVmReleaseResign(primary, {
              ...options,
              release: changedSeal,
            }),
          ).rejects.toThrow('vm_guest_artifact_identity');
        } finally {
          process.argv = safeArguments;
          control.mockReturnValue(controlArtifact);
        }
        expect(await inspectSeal()).toEqual(oldBytes);
        const refreshedOutput = await mkdtemp(join(root, 'refreshed-capture-'));
        const changed = await applyPersonVmReleaseResign(primary, {
          ...options,
          publish: { output: refreshedOutput, approved: approvedCapture },
        });
        expect(changed).toMatchObject({
          resignedVmCount: 1,
          dEntry: {
            sessions: [
              {
                checks: { actualVmStorage: true, nativeHistory: true },
                guestArtifactId: 'sha256:' + next.artifactSha256,
              },
            ],
          },
        });
        const updated = await inspectSeal();
        expect(JSON.parse(updated.toString('utf8'))).toMatchObject({
          artifactSha256: next.artifactSha256,
        });
        expect(JSON.parse(updated.toString('utf8')).launch?.workDisk).toEqual(
          launchSeal?.workDisk,
        );
        const refreshed = readDEntryNativeRetentionManifest(
          changed.refreshedCapture!.path,
          changed.refreshedCapture!.sha256,
        );
        expect(refreshed!.get(vmId)?.referenceDigest).toBe(digest(updated));
        expect(refreshed!.get(vmId)?.recoveredBirths).toEqual(
          inventory!.get(vmId)?.recoveredBirths,
        );
        expect(await readFile(captureSeal)).toEqual(oldBytes);
        expect(await readBirth()).toEqual(storedBirth);
        await expect(
          inspectPersonVmReleaseRollback({
            ...options,
            committedPrimary: primary,
          }),
        ).resolves.toMatchObject([{ vmId, referenceDigest: digest(oldBytes) }]);
        expect(await inspectSeal()).toEqual(updated);

        // This is the same durable split state as a loss after the catalog
        // commit and before the seal rename. The receipt remains intact.
        mount = await disks.attach(disk, signal);
        await writeFile(join(mount, referenceRelative), oldBytes);
        await disks.detach(disk, signal);
        mount = undefined;
        await expect(
          rollbackPersonVmReleaseResign(options),
        ).resolves.toMatchObject([{ vmId, referenceDigest: digest(oldBytes) }]);
        expect(await inspectSeal()).toEqual(oldBytes);
        expect(await readBirth()).toEqual(storedBirth);
        await verifyActualVmStorage(
          disks,
          {
            ...snapshot,
            sourceImage: await dEntrySourceImageIdentity(source),
          },
          { lane, vmId, employeeInstanceId: employee.id },
          disk.tier,
          originalMount,
          launchSeal?.workDisk,
          { ...native, memoryMiB, restartMemoryEnabled: false },
          signal,
          debugfs,
        );

        // The provider checks the retained seal and physical mount on both
        // boots. The isolated SQL fixture owns the exact VM tuple.
        async function bootAndRead(artifact: typeof old, highWater = 1) {
          mount = await disks.attach(disk, signal);
          const config = artifact === old ? originalNative : native;
          const accountLaunch = native.accountLaunch!;
          const Provider =
            artifact === old ? PreviousPersonVm : MicrosandboxPersonVm;
          const provider = new Provider({
            ...config,
            memoryMiB,
            finalizedJournalHighWater: highWater,
            launch: {
              artifactRoot: accountLaunch.artifactRoot,
              probeSha256: accountLaunch.probeSha256,
              profile: createProductionLaunchProfiles(config.image, memoryMiB)
                .platform,
              workDisk: {
                disk: disks,
                async withCurrent(selected, active, operation) {
                  const assertCurrent = async () => {
                    active.throwIfAborted();
                    expect(selected).toEqual(binding);
                    const [owner] = await sql`
                      select vm_id from person_virtual_machines where vm_id=${selected.vmId}
                        and organization_id=${selected.organizationId}
                        and person_id=${selected.personId}
                        and instance_id=${selected.instanceId} and lease_epoch=${selected.leaseEpoch}
                        and phase='stopped' and disk_retained and lease_owner is null`;
                    expect(owner?.vm_id).toBe(selected.vmId);
                  };
                  await assertCurrent();
                  const result = await operation(active, assertCurrent);
                  await assertCurrent();
                  return result;
                },
              },
            },
          });
          await provider.prepare(binding, mount, signal);
          nativeMayBeRunning = true;
          await provider.start(binding, signal);
          if (highWater === 2) {
            expect(
              (await readdir(join(mount, 'microsandbox'))).filter((name) =>
                name.startsWith('.allrice-dsh-resign-'),
              ),
            ).toEqual([]);
            expect(
              (await readdir(dirname(legacyRaw(mount, sandbox)))).filter(
                (name) => name.startsWith('.allrice-system-disk-'),
              ),
            ).toEqual([]);
          }
          expect(
            await run([
              'exec',
              sandbox,
              '--workdir',
              '/',
              '--',
              '/usr/local/bin/node',
              '--version',
            ]),
          ).toContain(artifact === old ? 'v22.23.2' : 'v24.22.3');
          expect(
            await run([
              'exec',
              sandbox,
              '--workdir',
              '/',
              '--',
              '/usr/local/bin/node',
              join(artifact.guestDirectory, guestCli),
              '--version',
            ]),
          ).toContain(artifact === old ? '0.2.1-rc.2' : newVersion);
          await provider.stop(binding, signal);
          nativeMayBeRunning = false;
          await disks.detach(disk, signal);
          mount = undefined;
          await disks.verifyOffline(disk, signal);
        }
        await bootAndRead(old);
        const fresh = await capture();
        const nextOperation = {
          ...options,
          operationId: randomUUID(),
          dEntryRetention: fresh.inventory,
        };
        await applyPersonVmReleaseResign(primary, nextOperation);
        const candidateBytes = await inspectSeal();
        await bootAndRead(next);
        const everyday = join(root, 'everyday-journal');
        await cp(sessions, everyday, { recursive: true });
        const writerCtx = new Context();
        try {
          await writerCtx.plugin(persistence, { root: everyday }).await();
          const store = writerCtx.get(
            'sessionPersistence',
          ) as SessionPersistence;
          await using writer = await store.open(
            SessionId(nativeSessionId),
            'write',
            { signal },
          );
          const prior = await writer.read(0, undefined, { signal });
          const seq = prior.events.at(-1)!.seq + 1;
          await writer.append([
            {
              type: 'agent/inbox/spliced',
              seq: SessionSeq(seq),
              time: Date.now(),
              data: {
                target: 'next-turn',
                start: 0,
                inserted: [
                  createUserMessage({
                    content: [
                      { type: 'text', text: '日常聊天写入后的下一次部署' },
                    ],
                    source: { kind: 'user' },
                  }),
                ],
              },
            },
          ]);
          await writer.flush();
        } finally {
          await writerCtx.fiber.dispose();
        }
        mount = await disks.attach(disk, signal);
        const originalWork = await readFile(join(mount, 'work-4.1.ext4'));
        await importJournals(
          join(mount, 'work-4.1.ext4'),
          everyday,
          '/.allrice-host-private/dsh/sessions',
          true,
        );
        await disks.detach(disk, signal);
        mount = undefined;
        const normal = { ...options, liveRetention: true };
        await expect(
          checkNativeReleaseCandidate(primary, {
            ...normal,
            phase: 'pre-stop',
          }),
        ).resolves.toMatchObject({ dEntry: { verified: 1 } });
        await expect(
          checkNativeReleaseCandidate(primary, { ...normal, phase: 'stopped' }),
        ).resolves.toMatchObject({
          dEntry: {
            verified: 1,
            sessions: [
              expect.objectContaining({
                checks: expect.objectContaining({
                  actualVmStorage: true,
                  nativeHistory: true,
                }),
              }),
            ],
          },
        });
        await expect(
          checkNativeReleaseCandidate(primary, {
            ...options,
            dEntryRetention: refreshed,
            phase: 'stopped',
          }),
        ).rejects.toThrow('vm_source_image_identity');
        const nextCapture = await captureNativeRetention({
          source: release,
          generation: newGeneration,
          output: await mkdtemp(join(root, 'next-capture-')),
          prior: changed.refreshedCapture,
          sql,
          ext4Reader: debugfs,
        });
        expect(
          readDEntryNativeRetentionManifest(
            nextCapture.path,
            nextCapture.sha256,
          )?.get(vmId)?.recoveredBirths,
        ).toEqual(refreshed!.get(vmId)?.recoveredBirths);
        // Rollback also binds the ext4 metadata to the original work image.
        mount = await disks.attach(disk, signal);
        await writeFile(join(mount, 'work-4.1.ext4'), originalWork);
        await disks.detach(disk, signal);
        mount = undefined;
        await verifyActualVmStorage(
          disks,
          {
            ...fresh.snapshot,
            sourceImage: await dEntrySourceImageIdentity(source),
            referenceDigest: digest(candidateBytes),
          },
          { lane, vmId, employeeInstanceId: employee.id },
          disk.tier,
          originalMount,
          launchSeal?.workDisk,
          { ...native, memoryMiB, restartMemoryEnabled: false },
          signal,
          debugfs,
        );
        expect(await readBirth()).toEqual(storedBirth);
        await expect(
          rollbackPersonVmReleaseResign(nextOperation),
        ).resolves.toMatchObject([{ vmId, referenceDigest: digest(oldBytes) }]);
        expect(await inspectSeal()).toEqual(oldBytes);
        await bootAndRead(old);
        expect(await readBirth()).toEqual(storedBirth);
        console.info(
          'Verified the original, candidate and rolled-back Guest boots and retained data',
        );
        {
          const beforeStop = await capture();
          const time = new Date(Date.now() - 60_000);
          await utimes(source, time, time);
          const stoppedOptions = {
            ...options,
            operationId: randomUUID(),
            dEntryRetention: beforeStop.inventory,
          };
          await expect(
            applyPersonVmReleaseResign(primary, stoppedOptions),
          ).rejects.toThrow('vm_source_image_identity');
          await expect(
            rollbackPersonVmReleaseResign({
              ...stoppedOptions,
              rollbackReadOnly: true,
              ext4Reader: join(root, 'reader-unavailable-during-recovery'),
            }),
          ).resolves.toEqual([]);
          expect(await inspectSeal()).toEqual(oldBytes);

          // The live append comes from the real writer. Only the sparseimage
          // observation is refreshed below so that the stale journal is exposed.
          const live = join(root, 'live-export');
          await cp(sessions, live, { recursive: true });
          const liveCtx = new Context();
          try {
            await liveCtx.plugin(persistence, { root: live }).await();
            const store = liveCtx.get(
              'sessionPersistence',
            ) as SessionPersistence;
            await using writer = await store.open(
              SessionId(nativeSessionId),
              'write',
            );
            await writer.append([
              {
                type: 'agent/inbox/spliced',
                data: {
                  target: 'next-turn',
                  start: 1,
                  inserted: [
                    createUserMessage({
                      content: [
                        {
                          type: 'text',
                          text: 'Accepted after capture and before stop',
                        },
                      ],
                      source: { kind: 'user' },
                    }),
                  ],
                },
                seq: SessionSeq(1),
                time: Date.now(),
              },
            ]);
            await writer.flush();
          } finally {
            await liveCtx.fiber.dispose();
          }
          mount = await disks.attach(disk, signal);
          await importJournals(
            join(mount, 'work-4.1.ext4'),
            live,
            '/.allrice-host-private/dsh/sessions',
            true,
          );
          await disks.detach(disk, signal);
          mount = undefined;
          const observed = await capture();
          const stale = {
            ...options,
            operationId: randomUUID(),
            dEntryRetention: observed.inventory,
          };
          await expect(
            applyPersonVmReleaseResign(primary, stale),
          ).rejects.toThrow('vm_actual_storage_capture_digest');
          await expect(
            inspectPersonVmReleaseRollback({
              ...stale,
              committedPrimary: primary,
            }),
          ).rejects.toThrow('vm_actual_storage_capture_digest');
          await expect(
            rollbackPersonVmReleaseResign({
              ...stale,
              rollbackReadOnly: true,
            }),
          ).resolves.toEqual([]);
          expect(await inspectSeal()).toEqual(oldBytes);
          await verifyActualVmStorage(
            disks,
            {
              ...observed.snapshot,
              nativeStorageDigests: {
                [vmId + '/account']: await digestDEntryNativeStorage(
                  live,
                  workspace,
                ),
              },
            },
            { lane, vmId, employeeInstanceId: employee.id },
            disk.tier,
            originalMount,
            launchSeal.workDisk,
            { ...native, memoryMiB, restartMemoryEnabled: false },
            signal,
            debugfs,
          );
          expect(await readBirth()).toEqual(storedBirth);
          await rm(sessions, { recursive: true, force: true });
          await cp(live, sessions, { recursive: true });
          nativeStorageDigests[vmId + '/account'] =
            await digestDEntryNativeStorage(sessions, workspace);

          const first = await capture();
          const late = await createRunAuthorityFixture(sql, {
            configure: false,
          });
          await sql`update allrice_chat_sessions set archived_at=now() where id=${late.session}`;
          const lateVm = 'ffffffff-ffff-4fff-8fff-fffffffffff0';
          const lateBinding = {
            vmId: lateVm,
            organizationId: late.org,
            personId: late.user,
            instanceId: randomUUID(),
            leaseEpoch: 1,
          };
          await sql`insert into person_virtual_machines
            (vm_id,person_id,organization_id,phase,disk_tier,native_created,disk_retained)
            values (${lateVm},${late.user},${late.org},'deleted','cold',true,true)`;
          const lateOptions = {
            ...options,
            operationId: randomUUID(),
            dEntryRetention: first.inventory,
          };
          const missing =
            'DSH_NATIVE_RESIGN_VM_CAPTURE_MISSING [' + lateVm + ']';
          await expect(
            planPersonVmReleaseResign(primary, lateOptions),
          ).rejects.toThrow(missing);
          const lateLogin = await createSession(late.user);
          const lateContext = (await authenticateSession(lateLogin.token, {
            organizationId: late.org,
            workspaceId: late.workspace,
          }))!;
          const lateEmployee = await createEmployeeInstance(lateContext, {
            expectedOwnerId: late.user,
            workspaceId: late.workspace,
            requestId: randomUUID(),
            profile: { name: 'Late VM retained Employee' },
          });
          const lateThread = await createChatSession(
            lateContext,
            {
              workspaceId: late.workspace,
              employeeInstanceId: lateEmployee.id,
              title: 'Accepted before writer stop',
            },
            { executionGeneration: '4.0' },
          );
          const lateTarget = {
            vmId: lateBinding.vmId,
            organizationId: lateBinding.organizationId,
            personId: lateBinding.personId,
            workspaceId: late.workspace,
            threadId: lateThread.id,
            employeeInstanceId: lateEmployee.id,
            nativeWorkspaceId: randomUUID(),
            cwd: '/work/employees/' + lateEmployee.id,
          };
          const latePreset = {
            agentPreset: dEntryEmployeeAgentPresetId(
              lateEmployee.id,
              lateEmployee.revision,
              lateEmployee.source.employeeVersionId,
            ),
            employeeRevision: lateEmployee.revision,
            employeeVersionId: lateEmployee.source.employeeVersionId,
          };
          const lateSessionId = randomUUID();
          await sql`update person_virtual_machines set phase='stopped',disk_tier='warm',instance_id=${lateBinding.instanceId},lease_epoch=1 where vm_id=${lateVm}`;
          await sql.begin(async (tx) => {
            const pin = {
              ...latePreset,
              instructions: 'Preserved late fixture instructions',
            };
            expect(
              await claimDEntryEmployeeSessionRoot(tx, lateTarget, pin),
            ).toBeTruthy();
            await pinDEntryEmployeeSession(
              tx,
              {
                ...lateTarget,
                preset: latePreset,
                nativeSessionId: lateSessionId,
                parentNativeSessionId: null,
              },
              birth,
            );
          });
          const readLateBirth =
            () => sql`select birth_artifact, native_session_id as session_id, xmin::text
            from allrice_d_entry_employee_sessions where vm_id=${lateVm}`;
          const storedLateBirth = await readLateBirth();
          expect(storedLateBirth).toMatchObject([
            { birth_artifact: birth, session_id: lateSessionId },
          ]);
          await expect(
            applyPersonVmReleaseResign(primary, lateOptions),
          ).rejects.toThrow(missing);
          await expect(
            rollbackPersonVmReleaseResign({
              ...lateOptions,
              rollbackReadOnly: true,
            }),
          ).resolves.toEqual([]);
          expect(await inspectSeal()).toEqual(oldBytes);

          const lateDisk = { vmId: lateVm, tier: 'warm' as const };
          const lateSandbox = 'allrice-' + lateVm;
          const lateHome = '/.allrice-host-private/dsh';
          const lateCapture = join(dirname(captureRoot), lateVm);
          const lateSessions = join(
            lateCapture,
            'work',
            lateHome.slice(1),
            'sessions',
          );
          await seedJournal(
            lateSessions,
            lateSessionId,
            lateTarget.cwd,
            latePreset.agentPreset,
          );
          const lateDirectory = join(lateCapture, 'work', lateHome.slice(1));
          const lateWorkspace = join(lateDirectory, 'storages/workspace.json');
          await mkdir(dirname(lateWorkspace), { recursive: true });
          const workspaceBytes = (await readFile(workspace!, 'utf8'))
            .replaceAll(target.nativeWorkspaceId, lateTarget.nativeWorkspaceId)
            .replaceAll(target.cwd, lateTarget.cwd)
            .replaceAll(nativeSessionId, lateSessionId);
          await writeFile(lateWorkspace, workspaceBytes);
          const lateSealPath = join(lateCapture, referenceRelative);
          await mkdir(dirname(lateSealPath), { recursive: true });
          let lateMount: string | undefined;
          let lateRunning = false;
          const runLate = (args: string[], active = signal) =>
            runAt(lateVm, lateMount!, args, active);
          try {
            await disks.create(lateDisk, signal);
            lateMount = await disks.attach(lateDisk, signal);
            await oldProvider.prepare(lateBinding, lateMount, signal);
            const workDisk = join(lateMount, 'work-4.1.ext4');
            await createExt4(workDisk, join(lateCapture, 'work'));
            await chmod(workDisk, 0o600);
            const lateLaunch = await accountSeal(lateDisk, lateMount);
            const lateSeal = {
              ...oldSeal,
              vmId: lateVm,
              personId: late.user,
              organizationId: late.org,
              launch: lateLaunch,
            };
            const lateBytes = Buffer.from(
              JSON.stringify(lateSeal, null, 2) + '\n',
            );
            await writeFile(lateSealPath, lateBytes);
            await writeFile(join(lateMount, referenceRelative), lateBytes, {
              mode: 0o600,
            });
            lateRunning = true;
            await createGuest(lateBinding, lateMount, lateSeal, runLate);
            await runLate([
              'exec',
              lateSandbox,
              '--workdir',
              '/',
              '--',
              'sync',
            ]);
            await runLate(['stop', lateSandbox]);
            lateRunning = false;
            await disks.detach(lateDisk, signal);
            lateMount = undefined;
            const lateSnapshot = {
              vmId: lateVm,
              personId: late.user,
              organizationId: late.org,
              referenceDigest: digest(lateBytes),
              sourceImage: await dEntrySourceImageIdentity(
                disks.poolFiles(lateDisk).image,
              ),
              workDiskDigest: nativeRootDigest(lateLaunch.workDisk),
              nativeStorageDigests: {
                [lateVm + '/account']: await digestDEntryNativeStorage(
                  lateSessions,
                  lateWorkspace,
                ),
              },
              recoveredBirths: [],
            };
            const batchManifest = JSON.stringify({
              schemaVersion: 1,
              vms: [first.snapshot, lateSnapshot],
            });
            await writeFile(manifestPath, batchManifest);
            const batch = {
              ...options,
              operationId: randomUUID(),
              dEntryRetention: readDEntryNativeRetentionManifest(
                manifestPath,
                digest(batchManifest),
              ),
            };
            const inspectLateSeal = () =>
              disks.withReleaseReadOnlyMount(lateDisk, signal, (mounted) =>
                readFile(join(mounted, referenceRelative)),
              );
            const key = 'person-vm:' + late.user;
            const blocker = await sql.reserve();
            try {
              await expect(
                applyPersonVmReleaseResign(primary, {
                  ...batch,
                  async onPrepared() {
                    await blocker`select pg_advisory_lock(hashtextextended(${key},0))`;
                  },
                }),
              ).rejects.toThrow('DSH_NATIVE_RESIGN_VM_LEASE_BUSY');
            } finally {
              await blocker`select pg_advisory_unlock(hashtextextended(${key},0))`;
              blocker.release();
            }
            expect(
              JSON.parse((await inspectSeal()).toString()).artifactSha256,
            ).toBe(next.artifactSha256);
            expect(await inspectLateSeal()).toEqual(lateBytes);
            await expect(
              rollbackPersonVmReleaseResign(batch),
            ).resolves.toMatchObject([
              { vmId, referenceDigest: digest(oldBytes) },
              { vmId: lateVm, referenceDigest: digest(lateBytes) },
            ]);
            expect(await inspectSeal()).toEqual(oldBytes);
            expect(await inspectLateSeal()).toEqual(lateBytes);

            const afterRollback = JSON.stringify({
              schemaVersion: 1,
              vms: [
                {
                  ...first.snapshot,
                  sourceImage: await dEntrySourceImageIdentity(source),
                },
                {
                  ...lateSnapshot,
                  sourceImage: await dEntrySourceImageIdentity(
                    disks.poolFiles(lateDisk).image,
                  ),
                },
              ],
            });
            await writeFile(manifestPath, afterRollback);
            const stoppedGate = {
              ...batch,
              operationId: randomUUID(),
              dEntryRetention: readDEntryNativeRetentionManifest(
                manifestPath,
                digest(afterRollback),
              ),
            };
            const staleExport = join(lateSessions, 'unexpected-export');
            try {
              await expect(
                applyPersonVmReleaseResign(primary, {
                  ...stoppedGate,
                  async onPrepared() {
                    // Perturb only the exported copy after preparation. Both real
                    // volumes can switch before the final stopped check observes it.
                    await writeFile(staleExport, 'different export');
                  },
                }),
              ).rejects.toThrow('vm_storage_capture_digest');
              expect(
                JSON.parse((await inspectSeal()).toString()).artifactSha256,
              ).toBe(next.artifactSha256);
              expect(
                JSON.parse((await inspectLateSeal()).toString()).artifactSha256,
              ).toBe(next.artifactSha256);
            } finally {
              await rm(staleExport, { force: true });
            }
            await expect(
              rollbackPersonVmReleaseResign(stoppedGate),
            ).resolves.toMatchObject([
              { vmId, referenceDigest: digest(oldBytes) },
              { vmId: lateVm, referenceDigest: digest(lateBytes) },
            ]);
            expect(await inspectSeal()).toEqual(oldBytes);
            expect(await inspectLateSeal()).toEqual(lateBytes);
            expect(await readLateBirth()).toEqual(storedLateBirth);
            await disks.verifyOffline(disk, signal);
            await disks.verifyOffline(lateDisk, signal);
            console.info(
              'Verified both account disks after partial and final publication failures',
            );

            // Both histories remain registered. Capture both disks again
            // before advancing the shared journal contract.
            const captured = await capture();
            const finalManifest = JSON.stringify({
              schemaVersion: 1,
              vms: [
                captured.snapshot,
                {
                  ...lateSnapshot,
                  sourceImage: await dEntrySourceImageIdentity(
                    disks.poolFiles(lateDisk).image,
                  ),
                },
              ],
            });
            await writeFile(manifestPath, finalManifest);
            const fence = {
              ...options,
              operationId: randomUUID(),
              dEntryRetention: readDEntryNativeRetentionManifest(
                manifestPath,
                digest(finalManifest),
              ),
            };
            await expect(
              applyPersonVmReleaseResign(primary, fence),
            ).resolves.toMatchObject({ resignedVmCount: 2 });
            const beforeRefusal = await inspectSeal();
            const lateBeforeRefusal = await inspectLateSeal();
            expect(await readNativeJournalContractHighWater(sql)).toMatchObject(
              {
                highWater: 1,
              },
            );
            await expect(
              recordNativeJournalContract({ current: 2, readsFrom: 1 }, sql),
            ).resolves.toMatchObject({ highWater: 2 });
            await expect(rollbackPersonVmReleaseResign(fence)).rejects.toThrow(
              'DSH_NATIVE_JOURNAL_CONTRACT_AHEAD',
            );
            expect(await inspectSeal()).toEqual(beforeRefusal);
            expect(await inspectLateSeal()).toEqual(lateBeforeRefusal);
            await bootAndRead(next, 2);
            await expect(rollbackPersonVmReleaseResign(fence)).rejects.toThrow(
              'DSH_NATIVE_JOURNAL_CONTRACT_AHEAD',
            );
            expect(await inspectSeal()).toEqual(beforeRefusal);
            expect(await readBirth()).toEqual(storedBirth);
            expect(await readLateBirth()).toEqual(storedLateBirth);
            console.info(
              'Verified a new-generation boot and backup cleanup after journal high-water 2',
            );
          } finally {
            const cleanup = AbortSignal.timeout(30_000);
            try {
              if (lateRunning) await runLate(['stop', lateSandbox], cleanup);
            } finally {
              await disks.detach(lateDisk, cleanup);
              await disks.verifyOffline(lateDisk, cleanup);
            }
          }
        }
      } finally {
        process.argv = originalArgv;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        try {
          const cleanup = AbortSignal.timeout(30_000);
          if (nativeMayBeRunning)
            await run(['stop', sandbox], cleanup).catch((error: unknown) => {
              if (
                !(error instanceof Error) ||
                !('stderr' in error) ||
                error.stderr !== 'error: sandbox not found: ' + sandbox + '\n'
              )
                throw error;
            });
          await disks.detach(disk, cleanup);
          await disks.verifyOffline(disk, cleanup);
          expect(
            (await readdir(diskRoot)).filter((name) =>
              name.startsWith('.resign-'),
            ),
          ).toEqual([]);
          await rm(root, { recursive: true, force: true });
          await rm(short, { recursive: true, force: true });
        } finally {
          await dbFixture.close();
        }
      }
    },
  );
}
