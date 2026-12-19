/** Dedicated PostgreSQL schema, real encrypted APFS, ext4 and Microsandbox
 * 0.7.16. The two DSH publishers are fixture releases and use local DSH
 * persistence for the saved session. No shared Dev service is opened. */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  lstat,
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
import type * as Contracts from '@allrice/contracts';
import { dEntryEmployeeAgentPresetId } from '@allrice/contracts';
import {
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  MicrosandboxPersonVm,
  createReadonlyVolumeResolver,
  readPersonVmWorkDiskFile,
} from '@allrice/person-vm';
import { retainedReadonlyMounts } from '../../../../packages/person-vm/src/readonly-artifact.ts';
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
  checkNativeReleaseCandidate,
  dEntrySourceImageIdentity,
  digestDEntryNativeStorage,
  planPersonVmReleaseResign,
  rollbackPersonVmReleaseResign,
  verifyActualVmStorage,
} from '../../src/harness/dsh-native-release-check.js';
import { createProductionLaunchProfiles } from '../../src/person-vm/production-launch-profile.js';
import { productionInputsFixture } from '../../src/person-vm/production-inputs.fixture.js';
import type { ProductionHostConfiguration } from '../../src/person-vm/production-config.js';

const { oldGeneration, newGeneration } = vi.hoisted(() => ({
  oldGeneration: 'dsh-0.2.1-rc.2-687f282',
  newGeneration: 'dsh-0.3.0-3333333',
}));
vi.mock('@allrice/contracts', async (importOriginal) => {
  const original = await importOriginal<typeof Contracts>();
  return {
    ...original,
    NATIVE_JOURNAL_CONTRACT: { current: 2, readsFrom: 1 },
    DSH_INSTALLED_DISTRIBUTION: {
      ...original.DSH_INSTALLED_DISTRIBUTION,
      generation: newGeneration,
      version: '0.3.0',
      nativeSessionCompatibility: [
        {
          birthGeneration: oldGeneration,
          runtimeGeneration: newGeneration,
          profileId: 'account',
          birthJournalContract: 1,
          journalContract: 2,
          replayEvidence: 'sha256:' + 'e'.repeat(64),
        },
      ],
    },
  };
});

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
const primary = {
  artifactId: digest('approved candidate Worker'),
  generation: newGeneration,
};
const entrypoint = join(
  import.meta.dirname,
  '../../dsh/allrice-jsonrpc-runtime.mjs',
);

async function makeArtifact(root: string, version: string) {
  const artifactSha256 = hash(version);
  const release = join(root, artifactSha256);
  const hostDirectory = join(release, 'public');
  const directory = {
    artifactSha256,
    hostDirectory,
    descriptorPath: join(release, 'descriptor.json'),
    guestDirectory: '/opt/allrice/dsh/' + artifactSha256,
    manifestSha256: hash(version + 'manifest'),
    treeSha256: hash(version + 'tree'),
  };
  const descriptor = JSON.stringify({
    ...directory,
    kind: 'allrice-dsh-readonly-directory-v2',
    baseImage: image,
    dshVersion: version,
    nodeVersion: '22.23.2',
    publisherSha256: hash('publisher'),
    gateSha256: hash('gate'),
  });
  await mkdir(hostDirectory, { recursive: true });
  await writeFile(join(hostDirectory, 'fixture.txt'), version, { mode: 0o444 });
  await writeFile(directory.descriptorPath, descriptor, { mode: 0o444 });
  return { ...directory, sealedManifestSha256: hash(descriptor) };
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
          version: previous ? '0.2.1-rc.2' : '0.3.0',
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
  it.skipIf(!enabled)(
    'switches and rolls back the actual encrypted ' + lane + ' Person VM',
    {
      tags: ['platform:macos', 'manual:ALLRICE_MET309_EXT4_TOOLS', manual],
      timeout: 720_000,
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
      await mkdir(diskRoot, { mode: 0o700 });
      const disks = new ApfsPersonVmDisk({
        root: diskRoot,
        keys: new FilePersonVmKeyStore(keyRoot),
        capacityGiB: 8,
      });
      const signal = AbortSignal.timeout(690_000);
      const debugfs = join(ext4Tools!, 'debugfs/debugfs');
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
          join(ext4Tools!, 'misc/mke2fs'),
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
        const old = await makeArtifact(root, '0.2.1-rc.2');
        const next = await makeArtifact(root, '0.3.0');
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
            await pinDEntryEmployeeSession(
              tx,
              {
                ...target,
                preset,
                nativeSessionId,
                parentNativeSessionId: null,
              },
              birth,
            );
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
        expect(storedBirth).toMatchObject([{ birth_artifact: birth }]);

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
        configuration.disk = { root: diskRoot, keyRoot, capacityGiB: 8 };
        const memoryMiB = configuration.memory.policy.physicalBytes / 1024 ** 2;
        const native = configuration.native;
        Object.assign(native, {
          binary: msb,
          libkrunfw,
          agentd,
          image,
          socketRoot: short,
          rootDiskGiB: 2,
          artifactChecksums: {
            binary: digest(await readFile(msb)),
            libkrunfw: digest(await readFile(libkrunfw)),
            agentd: digest(await readFile(agentd)),
          },
          readonlyDshDirectory: next,
        });
        configuration.web.cliPath = next.guestDirectory + '/cli.mjs';
        const oldProvider = new MicrosandboxPersonVm({ ...native, memoryMiB });
        await disks.create(disk, signal);
        mount = await disks.attach(disk, signal);
        await oldProvider.prepare(binding, mount, signal);

        const controls = native.readonlyCommandMemoryDirectory;
        let launchSeal:
          | (Omit<
              Awaited<
                ReturnType<ReturnType<typeof createReadonlyVolumeResolver>>
              >,
              'workDisk'
            > & {
              workDisk: {
                hostPath: string;
                inode: string;
                accountImage: { volumeUuid: string; inode: string };
              };
            })
          | undefined;
        if (lane === 'account') {
          const artifacts = join(root, 'account-artifacts');
          const probeDisk = join(root, 'probe.ext4');
          const empty = join(root, 'empty');
          await mkdir(empty);
          await createExt4(probeDisk, empty);
          const probe = await readFile(probeDisk);
          const probeSha256 = hash(probe);
          const probeParent = join(artifacts, '.mount-probe', probeSha256);
          await mkdir(probeParent, { recursive: true });
          await writeFile(join(probeParent, 'volume.ext4'), probe, {
            mode: 0o444,
          });
          const templatePath = join(artifacts, 'empty-work.ext4');
          await writeFile(templatePath, probe, { mode: 0o444 });
          const workPath = join(mount, 'work-4.1.ext4');
          await createExt4(workPath, join(captureRoot, 'work'));
          await chmod(workPath, 0o600);
          native.accountLaunch = {
            artifactRoot: artifacts,
            probeSha256,
            workTemplate: { path: templatePath, sha256: probeSha256 },
            imageProof: JSON.parse(
              await readFile(join(nativeTools!, 'image-proof.json'), 'utf8'),
            ),
          };
          const profile = createProductionLaunchProfiles(
            image,
            memoryMiB,
          ).platform;
          const measured = await readPersonVmWorkDiskFile(mount, signal);
          const mounted = await disks.inspectMount(disk, signal);
          if (mounted.state !== 'attached' || !mounted.imageReceipt)
            throw Error('missing custody');
          launchSeal = {
            ...(await createReadonlyVolumeResolver(artifacts, probeSha256)(
              profile,
              signal,
            )),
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
          const cache = join(nativeTools!, 'cache');
          if (
            await lstat(cache).then(
              (stat) => stat.isDirectory(),
              (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return false;
                throw error;
              },
            )
          ) {
            await cp(cache, join(mounted, 'microsandbox/cache'), {
              recursive: true,
            });
          } else {
            await send(['pull', image, '--materialize', 'flat', '--quiet']);
          }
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
            'flat:2G,clone=auto',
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
            recoveredBirths: [],
          };
          const json = JSON.stringify({ schemaVersion: 1, vms: [snapshot] });
          await writeFile(manifestPath, json);
          return {
            snapshot,
            inventory: readDEntryNativeRetentionManifest(
              manifestPath,
              digest(json),
            ),
          };
        }
        const { snapshot, inventory } = await capture();
        const release = await sealBuild(join(root, 'release'), configuration);
        const previous = await sealBuild(
          join(root, 'previous'),
          {
            ...configuration,
            native: { ...native, readonlyDshDirectory: old },
            web: {
              ...configuration.web,
              cliPath: old.guestDirectory + '/cli.mjs',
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
          version: '0.3.0',
          command: process.execPath,
          args: [entrypoint],
          profile: '',
        });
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
        await expect(
          planPersonVmReleaseResign(primary, options),
        ).resolves.toMatchObject({ dEntry: { verified: 1 } });
        if (lane === 'legacy') {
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
        const descriptor = await readFile(next.descriptorPath);
        await chmod(next.descriptorPath, 0o600);
        await writeFile(
          next.descriptorPath,
          Buffer.concat([descriptor, Buffer.from(' ')]),
        );
        await chmod(next.descriptorPath, 0o444);
        await expect(
          applyPersonVmReleaseResign(primary, options),
        ).rejects.toThrow('vm_guest_artifact_identity');
        await chmod(next.descriptorPath, 0o600);
        await writeFile(next.descriptorPath, descriptor);
        await chmod(next.descriptorPath, 0o444);
        expect(await inspectSeal()).toEqual(oldBytes);
        await expect(
          applyPersonVmReleaseResign(primary, options),
        ).resolves.toMatchObject({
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
        expect(await readBirth()).toEqual(storedBirth);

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

        // Exercise the pinned CLI's true boot path on the restored old and
        // re-signed candidate configurations. Fresh boot can write guest
        // filesystem housekeeping bytes, so compare retained journals again.
        async function bootAndRead(artifact: typeof old) {
          mount = await disks.attach(disk, signal);
          nativeMayBeRunning = true;
          await run(['start', sandbox]);
          expect(
            await run([
              'exec',
              sandbox,
              '--workdir',
              '/',
              '--',
              'cat',
              artifact.guestDirectory + '/fixture.txt',
            ]),
          ).toContain(artifact === old ? '0.2.1-rc.2' : '0.3.0');
          await run(['stop', sandbox]);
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
        if (lane === 'legacy') {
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
            legacyRaw(mount, sandbox),
            live,
            home + '/sessions',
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
                [vmId + '/employee/' + employee.id]:
                  await digestDEntryNativeStorage(live),
              },
            },
            { lane, vmId, employeeInstanceId: employee.id },
            disk.tier,
            originalMount,
            undefined,
            { ...native, memoryMiB, restartMemoryEnabled: false },
            signal,
            debugfs,
          );
          expect(await readBirth()).toEqual(storedBirth);
          await rm(sessions, { recursive: true, force: true });
          await cp(live, sessions, { recursive: true });
          nativeStorageDigests[vmId + '/employee/' + employee.id] =
            await digestDEntryNativeStorage(sessions);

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
            ...lateBinding,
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
          await pinLegacy(lateBinding, lateTarget, latePreset, lateSessionId);
          const readLateBirth =
            () => sql`select d_entry_native_root->'birthArtifact' as birth_artifact,
            d_entry_native_root->>'nativeSessionId' as session_id, xmin::text from allrice_chat_sessions
            where id=${lateThread.id}`;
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
          const lateHome =
            '/work/.allrice/employees/' + lateEmployee.id + '/dsh';
          const lateCapture = join(dirname(captureRoot), lateVm);
          const lateSessions = join(lateCapture, lateHome.slice(1), 'sessions');
          await seedJournal(
            lateSessions,
            lateSessionId,
            lateTarget.cwd,
            latePreset.agentPreset,
          );
          const lateSeal = { ...oldSeal, vmId: lateVm, personId: late.user };
          const lateBytes = Buffer.from(
            JSON.stringify(lateSeal, null, 2) + '\n',
          );
          const lateSealPath = join(lateCapture, referenceRelative);
          await mkdir(dirname(lateSealPath), { recursive: true });
          await writeFile(lateSealPath, lateBytes);
          let lateMount: string | undefined;
          let lateRunning = false;
          const runLate = (args: string[], active = signal) =>
            runAt(lateVm, lateMount!, args, active);
          try {
            await disks.create(lateDisk, signal);
            lateMount = await disks.attach(lateDisk, signal);
            await oldProvider.prepare(lateBinding, lateMount, signal);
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
              'mkdir',
              '-p',
              lateHome + '/sessions',
            ]);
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
            await importJournals(
              legacyRaw(lateMount, lateSandbox),
              lateSessions,
              lateHome + '/sessions',
            );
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
              nativeStorageDigests: {
                [lateVm + '/employee/' + lateEmployee.id]:
                  await digestDEntryNativeStorage(lateSessions),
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
        if (lane === 'account') {
          const captured = await capture();
          const fence = {
            ...options,
            operationId: randomUUID(),
            dEntryRetention: captured.inventory,
          };
          await applyPersonVmReleaseResign(primary, fence);
          const beforeRefusal = await inspectSeal();
          expect(await readNativeJournalContractHighWater(sql)).toMatchObject({
            highWater: 1,
          });
          await expect(
            recordNativeJournalContract({ current: 2, readsFrom: 1 }, sql),
          ).resolves.toMatchObject({ highWater: 2 });
          await expect(rollbackPersonVmReleaseResign(fence)).rejects.toThrow(
            'DSH_NATIVE_JOURNAL_CONTRACT_AHEAD',
          );
          expect(await inspectSeal()).toEqual(beforeRefusal);
          expect(await readBirth()).toEqual(storedBirth);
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
