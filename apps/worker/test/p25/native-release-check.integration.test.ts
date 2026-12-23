/** MET-221 PR2b: deploy-dev's pre-stop check of a release candidate
 * (scripts/dev-release/verify-native-retention.mjs wraps this function).
 * Owned PostgreSQL schemas before and after 0218; no Dev services are used. */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as ContractExports from '@allrice/contracts';
import {
  DSH_INSTALLED_DISTRIBUTION,
  NATIVE_JOURNAL_CONTRACT,
  dEntryEmployeeAgentPresetId,
  dEntryMemberCancelRecord,
} from '@allrice/contracts';
import { createDEntryCutoverGateStore } from '../../../../packages/database/src/d-entry-account-cutover.ts';
import { dEntryReleasePolicyKey } from '../../../../packages/database/src/d-entry-release-policy.ts';
import { dispatchReplayedKey } from '../../../../packages/database/src/d-entry-task-queue/types.ts';
import { requireDEntryNativeIdentity } from '../../../../packages/database/src/d-entry.ts';
import { Context } from '@deepseek-ai/cordis';
import { GoalId } from '@deepseek-ai/dsh-goal';
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import {
  createAssistantMessage,
  createUserMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-title';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import { descriptorOf } from '@deepseek-ai/dsh-storage-domain';
import { workspaceDomainSpec } from '@deepseek-ai/dsh-workspace';
import {
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  MicrosandboxPersonVm,
} from '@allrice/person-vm';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  runtimeTaskFixture,
  createRuntimeFixtureDatabase,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { initializeNativeOncePartition } from '../../../../packages/database/src/native-schedule-once-product.ts';
import {
  assertNativeJournalContractCovers,
  NATIVE_JOURNAL_CONTRACT_KEY,
  readNativeJournalContractHighWater,
  recordNativeJournalContract,
} from '../../../../packages/database/src/native-journal-contract-store.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import {
  authenticateSession,
  createSession,
} from '../../../../packages/database/src/identity.ts';
import { createEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import { ensureGeneralEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import { createChatSession } from '../../../../packages/database/src/workspace/service.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
  readDEntryEmployeeSessionOrigin,
} from '../../../../packages/database/src/d-entry-employee-session.ts';
import {
  inspectDEntryNativeSessions,
  inspectDEntryLegacyRoots,
  readDEntryNativeRetentionManifest,
} from '../../../../packages/database/src/d-entry-native-root.ts';
import { inspectNativeContextCompatibility } from '../../../../packages/database/src/conversation/native-context-compatibility.ts';
import {
  dEntryTeamReturnRequestId,
  readDEntryTeamReturns,
} from '../../../../packages/database/src/d-entry-team-returns.ts';
import { nativeRootDigest } from '../../../../packages/database/src/conversation/current-execution-binding.ts';
import { prepareServiceBuildManifest } from '../../../../packages/database/src/service-build-identity.ts';
import * as NativeArtifact from '../../src/harness/dsh-native-artifact.js';
import { currentDEntryNativeDataPort } from '../../src/d-entry/native-data.js';
import type { ResolvedDEntryNativeOwner } from '../../src/d-entry/native-owner.js';
import {
  nativeDelegationResult,
  nativeInboxFacts,
  teamReturnInstruction,
} from '../../src/native-web/account-capabilities/native-proof.js';
import { readAccountDelegationStatuses } from '../../src/native-web/account-host/delegation.js';
import { installProductionDEntrySource } from '../../src/person-vm/production-dentry-source.js';
import type { ProductionHostConfiguration } from '../../src/person-vm/production-config.js';
import { productionInputsFixture } from '../../src/person-vm/production-inputs.fixture.js';
import {
  captureNativeRetention,
  checkNativeReleaseCandidate,
  dEntrySourceImageIdentity,
  digestDEntryNativeStorage,
  extractDEntryJournalTree,
  preserveHistoricalBirthArtifact,
  verifyActualVmStorage,
} from '../../src/harness/dsh-native-release-check.js';

const olderBirth = vi.hoisted(() => 'dsh-0.2.1-rc.2-687f282');
vi.mock('@allrice/contracts', async (importOriginal) => {
  const original = await importOriginal<typeof ContractExports>();
  const generation = 'dsh-0.3.0-3333333';
  return {
    ...original,
    NATIVE_JOURNAL_CONTRACT: { current: 2, readsFrom: 1 },
    DSH_INSTALLED_DISTRIBUTION: {
      ...original.DSH_INSTALLED_DISTRIBUTION,
      generation,
      version: '0.3.0',
      nativeSessionCompatibility: [
        {
          birthGeneration: olderBirth,
          runtimeGeneration: generation,
          profileId: 'account',
          birthJournalContract: 1,
          journalContract: 2,
          replayEvidence: 'sha256:' + 'e'.repeat(64),
        },
      ],
    },
  };
});
const digest = (text: string | Buffer) =>
  'sha256:' + createHash('sha256').update(text).digest('hex');
const localTools = process.env.ALLRICE_MET309_EXT4_TOOLS;
const debugfs = localTools
  ? join(localTools, 'debugfs/debugfs')
  : '/usr/sbin/debugfs';
const mke2fs = localTools
  ? join(localTools, 'misc/mke2fs')
  : '/usr/sbin/mke2fs';
const macos = process.platform === 'darwin';
const macosToolsTag = 'manual:ALLRICE_MET309_EXT4_TOOLS';

it('reuses the historical birth witness when a second capture recovers a session from the same generation', async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'allrice-birth-capture-')),
  );
  const reference = 'allrice-readonly-dsh.json';
  const descriptor = 'descriptor.json';
  const vm = randomUUID();
  const artifact = 'b'.repeat(64);
  const prior = join(root, 'prior', vm, 'birth', artifact);
  const second = join(root, 'second', vm, 'birth', artifact);
  const witness = {
    [reference]: JSON.stringify({ vmId: vm, artifactSha256: artifact }),
    [descriptor]: JSON.stringify({ dshVersion: '0.2.1-rc.2' }),
  };
  try {
    for (const capture of [prior, second]) {
      await mkdir(capture, { recursive: true, mode: 0o700 });
      for (const [name, contents] of Object.entries(witness))
        await writeFile(join(capture, name), contents, { mode: 0o600 });
    }
    const before = await lstat(join(second, reference));
    await expect(
      preserveHistoricalBirthArtifact(prior, second),
    ).resolves.toBeUndefined();
    expect((await lstat(join(second, reference))).ino).toBe(before.ino);
    for (const [name, bytes] of Object.entries(witness)) {
      await writeFile(join(second, name), 'different captured bytes');
      await expect(
        preserveHistoricalBirthArtifact(prior, second),
      ).rejects.toThrow('vm_snapshot_reference');
      expect(await readFile(join(prior, name), 'utf8')).toBe(bytes);
      await writeFile(join(second, name), bytes);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(macos && !localTools)(
  'matches the real ext4 journals to the preserved export and detects stale or substituted contents',
  { tags: macos ? [macosToolsTag] : [] },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'allrice-proof-ext4-')),
    );
    try {
      const home = '/.allrice-host-private/dsh';
      const input = join(root, 'payload');
      const sessions = join(input, home, 'sessions');
      const workspace = join(input, home, 'storages/workspace.json');
      const log = join(sessions, 'session~002Fid', 'journal.jsonl');
      await mkdir(dirname(log), { recursive: true });
      await mkdir(join(workspace, '..'), { recursive: true });
      await writeFile(workspace, '{"version":1}');
      await writeFile(log, '{"record":"approved"}\n');
      const expected = await digestDEntryNativeStorage(sessions, workspace);
      async function createAndRead(name: string, needsRecovery = false) {
        const disk = join(root, name + '.ext4');
        const output = join(root, name + '-extract');
        await mkdir(output);
        execFileSync(mke2fs, [
          '-q',
          '-F',
          '-t',
          'ext4',
          '-d',
          input,
          disk,
          '4096',
        ]);
        if (needsRecovery)
          execFileSync(debugfs, ['-w', '-R', 'feature needs_recovery', disk]);
        return extractDEntryJournalTree(
          disk,
          home,
          output,
          true,
          AbortSignal.timeout(15_000),
          debugfs,
        );
      }
      expect(await createAndRead('approved')).toBe(expected);
      await expect(createAndRead('dirty', true)).rejects.toThrow(
        'vm_work_disk_needs_recovery',
      );
      await writeFile(log, '{"record":"substitute"}\n');
      expect(await createAndRead('substitute')).not.toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(!macos || !localTools)(
  'reads legacy and account ext4 journals from the actual encrypted APFS backing after detach',
  { tags: ['platform:macos', macosToolsTag], timeout: 120_000 },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'allrice-retained-physical-')),
    );
    const id = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
    };
    const ref = { vmId: id.vmId, tier: 'warm' as const };
    const employeeInstanceId = randomUUID();
    const diskRoot = join(root, 'disks');
    const disks = new ApfsPersonVmDisk({
      root: diskRoot,
      keys: new FilePersonVmKeyStore(join(root, 'keys')),
      capacityGiB: 1,
    });
    const signal = AbortSignal.timeout(90_000);
    let socketRoot: string | undefined;
    try {
      socketRoot = await mkdtemp('/tmp/m');
      const configuration = {
        binary: '/fixture/msb',
        libkrunfw: '/fixture/libkrunfw',
        agentd: '/fixture/agentd',
        socketRoot,
        rootDiskGiB: 8,
        memoryMiB: 4096,
        restartMemoryEnabled: false,
      };
      const native = new MicrosandboxPersonVm({
        ...configuration,
        image: 'docker.io/library/node@sha256:' + 'c'.repeat(64),
        runner: async () => 'msb 0.7.16',
      });
      await disks.create(ref, signal);
      const originalMount = await disks.attach(ref, signal);
      await native.prepare(
        { ...id, instanceId: randomUUID(), leaseEpoch: 1 },
        originalMount,
        signal,
      );
      const configPath = join(originalMount, 'msb-config.json');
      const volume = await disks.inspectMount(ref, signal);
      if (volume.state !== 'attached' || !volume.imageReceipt)
        throw Error('Missing fixture disk custody');
      const legacyRelative = join(
        'microsandbox',
        'sandboxes',
        'allrice-' + id.vmId,
      );
      const legacyRoot = join(originalMount, legacyRelative, 'rootfs.raw');
      await mkdir(join(legacyRoot, '..'), { recursive: true, mode: 0o700 });
      const journalState = join(
        originalMount,
        legacyRelative,
        'root-disk.json',
      );
      const state = {
        schema: 'microsandbox.runtime-root-disk/1',
        volume_id: 'vol_' + '1'.repeat(32),
        layout: 'flat-root',
        device_id: 'vda',
        published_generation: 0,
        layers: [
          {
            layer_id: 'layer_' + '2'.repeat(32),
            path: legacyRoot,
            format: 'raw',
            integrity_root: null,
          },
        ],
      };
      await writeFile(journalState, JSON.stringify(state), { mode: 0o600 });
      const reference = JSON.stringify({
        version: 2,
        vmId: id.vmId,
        personId: id.personId,
      });
      await writeFile(
        join(originalMount, 'microsandbox/allrice-readonly-dsh.json'),
        reference,
        { mode: 0o600 },
      );

      async function makeDisk(path: string, home: string, account: boolean) {
        const payload = join(root, account ? 'account' : 'legacy');
        const sessions = join(payload, home, 'sessions');
        await mkdir(join(sessions, 'fixture'), { recursive: true });
        await writeFile(
          join(sessions, 'fixture/session.v3.jsonl'),
          '{"retained":true}\n',
        );
        const workspace = account
          ? join(payload, home, 'storages/workspace.json')
          : undefined;
        if (workspace) {
          await mkdir(join(workspace, '..'), { recursive: true });
          await writeFile(workspace, '{}');
        }
        execFileSync(mke2fs, [
          '-q',
          '-F',
          '-t',
          'ext4',
          '-d',
          payload,
          path,
          '4096',
        ]);
        await chmod(path, 0o600);
        return digestDEntryNativeStorage(sessions, workspace);
      }
      const accountPath = join(originalMount, 'work-4.1.ext4');
      const legacyDigest = await makeDisk(
        legacyRoot,
        '/work/.allrice/employees/' + employeeInstanceId + '/dsh',
        false,
      );
      const accountDigest = await makeDisk(
        accountPath,
        '/.allrice-host-private/dsh',
        true,
      );
      const work = {
        hostPath: accountPath,
        inode: String((await lstat(accountPath, { bigint: true })).ino),
        accountImage: {
          volumeUuid: volume.imageReceipt.volumeUuid,
          inode: volume.imageReceipt.inode,
        },
      };
      const sourcePath = join(diskRoot, 'warm', id.vmId + '.sparseimage');
      async function check(lane: 'legacy' | 'account') {
        return verifyActualVmStorage(
          disks,
          {
            ...id,
            sourceImage: await dEntrySourceImageIdentity(sourcePath),
            referenceDigest: digest(reference),
            nativeStorageDigests: {
              [id.vmId + '/account']: accountDigest,
              [id.vmId + '/employee/' + employeeInstanceId]: legacyDigest,
            },
          },
          { lane, vmId: id.vmId, employeeInstanceId },
          ref.tier,
          originalMount,
          lane === 'account' ? work : undefined,
          configuration,
          signal,
          debugfs,
        );
      }
      await disks.detach(ref, signal);
      await expect(check('legacy')).resolves.toBeUndefined();
      await expect(check('account')).resolves.toMatchObject({
        reference: work,
      });
      expect((await disks.inspectMount(ref, signal)).state).toBe('absent');

      await disks.attach(ref, signal);
      await chmod(configPath, 0o644);
      await disks.detach(ref, signal);
      await expect(check('account')).rejects.toThrow(
        'vm_retained_configuration',
      );
      expect((await disks.inspectMount(ref, signal)).state).toBe('absent');

      await disks.attach(ref, signal);
      await chmod(configPath, 0o600);
      const config = await readFile(configPath, 'utf8');
      await writeFile(
        configPath,
        config.replace('/fixture/msb', '/fixture/other'),
      );
      await disks.detach(ref, signal);
      await expect(check('legacy')).rejects.toThrow(
        'vm_retained_configuration',
      );
      expect((await disks.inspectMount(ref, signal)).state).toBe('absent');

      await disks.attach(ref, signal);
      await writeFile(configPath, config);
      await chmod(accountPath, 0o644);
      await writeFile(journalState, JSON.stringify({ ...state, layers: [] }));
      await disks.detach(ref, signal);
      await expect(check('account')).rejects.toThrow('vm_work_disk_identity');
      await expect(check('legacy')).rejects.toThrow('vm_work_disk_layout');
      expect((await disks.inspectMount(ref, signal)).state).toBe('absent');
    } finally {
      const cleanup = AbortSignal.timeout(20_000);
      await disks.detach(ref, cleanup);
      await disks.verifyOffline(ref, cleanup);
      await rm(root, { recursive: true, force: true });
      if (socketRoot) await rm(socketRoot, { recursive: true, force: true });
    }
  },
);
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const primary = {
  artifactId: 'sha256:' + 'a'.repeat(64),
  generation: DSH_INSTALLED_DISTRIBUTION.generation,
};

/** Supply an approved artifact identity without loading a DSH runtime. The
 * candidate Worker and Host configuration still go through the real seal. */
async function withCandidateBuild(
  sql: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
  run: (fixture: {
    check(
      phase?: 'pre-stop' | 'stopped',
    ): ReturnType<typeof checkNativeReleaseCandidate>;
    capture(output: string): ReturnType<typeof captureNativeRetention>;
    seal(
      overrides?: Record<string, number>,
      updateNative?: (
        native: ProductionHostConfiguration['native'],
      ) => ProductionHostConfiguration['native'],
    ): Promise<void>;
    clearSeal(): Promise<void>;
    prepareAccountLaunch(): Promise<
      readonly { path: string; contents: Buffer }[]
    >;
  }) => Promise<void>,
) {
  const inputs = await productionInputsFixture();
  const argv = process.argv;
  const root = await realpath(inputs.root);
  const release = {
    root,
    sourceSha: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  };
  const wrapper = 'scripts/dev-release/verify-native-retention.mjs';
  const manifestPath = join(root, '.local/dev-build-identity.json');
  const configurationPath = join(root, '.local/person-vm-host.json');
  const approved = vi
    .spyOn(NativeArtifact, 'currentDshNativeControlArtifact')
    .mockReturnValue({
      ...primary,
      root,
      content: { schemaVersion: 2, files: [], packages: [] },
    });
  try {
    await Promise.all(
      [
        '.local',
        'packages',
        'patches',
        'apps/web/.next/server',
        'apps/web/.next/static',
        'apps/web/server',
      ].map((path) => mkdir(join(root, path), { recursive: true })),
    );
    const files = {
      [wrapper]: '',
      'apps/web/.next/BUILD_ID': 'fixture',
      'apps/web/server.mjs': '',
      'apps/web/package.json': '{"name":"@allrice/web"}',
      'apps/worker/dist/index.js': '',
      'apps/worker/package.json': JSON.stringify({
        name: '@allrice/worker',
        dependencies: { '@allrice/contracts': 'workspace:*' },
      }),
      'apps/worker/dsh/distribution.json': JSON.stringify({
        installedGeneration: primary.generation,
        generations: [
          {
            generation: primary.generation,
            version: DSH_INSTALLED_DISTRIBUTION.version,
          },
        ],
      }),
      'apps/worker/dsh/compatibility.json': '{}',
      'apps/worker/dsh/patch-ledger.json': '{}',
      'apps/worker/dsh/upstream.json': '{}',
      'packages/contracts/package.json':
        '{"name":"@allrice/contracts","main":"./dist/native-journal-contract.js"}',
      'packages/contracts/dist/native-journal-contract.js':
        'export const NATIVE_JOURNAL_CONTRACT = { current: 2, readsFrom: 1 };',
      'package.json': '{"name":"fixture"}',
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': '',
    };
    for (const [relative, text] of Object.entries(files)) {
      const path = join(root, relative);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    }
    const links = join(root, 'apps/worker/node_modules/@allrice');
    await mkdir(links, { recursive: true });
    await symlink(join(root, 'packages/contracts'), join(links, 'contracts'));
    process.argv = [argv[0]!, join(root, wrapper)];
    await run({
      check: (phase) =>
        checkNativeReleaseCandidate(primary, { sql, release, phase }),
      capture: (output) =>
        captureNativeRetention({
          source: release,
          generation: primary.generation,
          output,
          sql,
        }),
      async seal(overrides, updateNative) {
        if (overrides || updateNative) {
          const { configuration } = inputs.loaded;
          await writeFile(
            configurationPath,
            JSON.stringify({
              ...configuration,
              native: updateNative
                ? updateNative(configuration.native)
                : configuration.native,
              employeePortSlots: 5,
              lifecycle: { ...configuration.lifecycle, ...overrides },
            }),
            { mode: 0o600 },
          );
        }
        const manifest = await prepareServiceBuildManifest(release);
        await writeFile(manifestPath, JSON.stringify(manifest));
      },
      clearSeal: () => rm(manifestPath),
      async prepareAccountLaunch() {
        const artifactRoot = join(root, 'account-artifacts');
        const configJson = JSON.stringify({
          os: 'linux',
          architecture: 'arm64',
        });
        const manifestJson = JSON.stringify({
          schemaVersion: 2,
          config: { digest: digest(configJson) },
        });
        const probe = Buffer.from('sealed mount probe');
        const probeSha256 = digest(probe).slice(7);
        const probeDirectory = join(artifactRoot, '.mount-probe', probeSha256);
        await mkdir(probeDirectory, { recursive: true });
        const template = Buffer.alloc(1024 ** 2);
        template.writeUInt16LE(0xef53, 1024 + 56);
        const files = [
          { path: join(artifactRoot, 'empty-work.ext4'), contents: template },
          { path: join(probeDirectory, 'volume.ext4'), contents: probe },
        ] as const;
        for (const { path, contents } of files)
          await writeFile(path, contents, { mode: 0o444 });
        const { native } = inputs.loaded.configuration;
        native.image = 'example.test/account-fixture@' + digest(manifestJson);
        native.accountLaunch = {
          artifactRoot,
          probeSha256,
          workTemplate: {
            path: files[0].path,
            sha256: digest(template).slice(7),
          },
          imageProof: { manifestJson, configJson },
        };
        return files;
      },
    });
  } finally {
    process.argv = argv;
    approved.mockRestore();
    await rm(inputs.root, { recursive: true, force: true });
  }
}

async function verifyCandidateAccountStartup(
  db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
  expectedSessions: string[],
  lane: 'frozen' | 'new-open' = 'new-open',
) {
  const cutover = createDEntryCutoverGateStore(db);
  const plan = {
    cutoverId: randomUUID(),
    generation: '41',
    fence: randomUUID(),
    plan: 'a'.repeat(64),
  };
  await cutover.freeze(plan);
  try {
    if (lane === 'new-open') {
      const activation = 'b'.repeat(64);
      await cutover.openOnce(plan, activation, async () => activation);
    }
    await withCandidateBuild(
      db,
      async ({ check, seal, prepareAccountLaunch }) => {
        for (const phase of ['pre-stop', 'stopped'] as const) {
          await expect(check(phase)).rejects.toThrow(
            'vm_candidate_host_configuration',
          );
        }
        const files = await prepareAccountLaunch();
        await seal({ employeeMaxRunning: 5 });
        expect(
          (await check()).dEntry.sessions.map(({ status }) => status),
        ).toEqual(expectedSessions);
        for (const phase of ['pre-stop', 'stopped'] as const) {
          for (const socketRoot of ['/tmp/123456789', '/tmp/1234567é']) {
            await seal({}, (native) => ({ ...native, socketRoot }));
            expect(
              (await check(phase)).dEntry.sessions.map(({ status }) => status),
            ).toEqual(expectedSessions);
          }
          for (const socketRoot of ['/tmp/1234567890', '/tmp/12345678é']) {
            await seal({}, (native) => ({ ...native, socketRoot }));
            await expect(check(phase)).rejects.toThrow(
              'vm_candidate_host_configuration',
            );
          }
          await seal({}, (native) => ({
            ...native,
            socketRoot: '/tmp/123456789',
            readonlyDshDirectory: {
              ...native.readonlyDshDirectory,
              hostDirectory: join(
                native.readonlyDshDirectory.hostDirectory,
                'wrong-layout',
              ),
            },
          }));
          await expect(check(phase)).rejects.toThrow(
            'vm_candidate_host_configuration',
          );
        }
        await seal({ employeeMaxRunning: 5 });
        for (const { path, contents } of files) {
          await rm(path);
          for (const phase of ['pre-stop', 'stopped'] as const) {
            await expect(check(phase)).rejects.toThrow(
              'vm_candidate_account_startup_artifacts',
            );
          }
          const modified = Buffer.from(contents);
          modified[0] = modified[0]! ^ 1;
          await writeFile(path, modified, { mode: 0o444 });
          for (const phase of ['pre-stop', 'stopped'] as const) {
            await expect(check(phase)).rejects.toThrow(
              'vm_candidate_account_startup_artifacts',
            );
          }
          await rm(path);
          await writeFile(path, contents, { mode: 0o444 });
        }
        expect(
          (await check()).dEntry.sessions.map(({ status }) => status),
        ).toEqual(expectedSessions);
      },
    );
  } finally {
    await db`delete from allrice_settings where scope_type='system' and key='d_entry_account_cutover'
      and value->>'cutoverId'=${plan.cutoverId}`;
  }
}

suite.each(['0217_brand_content_feedback.sql', undefined] as const)(
  'release candidate pre-stop check (checkpoint %s)',
  (throughMigration) => {
    function itWithLatestSchema(
      name: string,
      run: () => Promise<void>,
      timeout?: number,
    ) {
      if (throughMigration === undefined) it(name, run, timeout);
    }

    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let runtimeRoot: string;
    let stateRoot: string;
    const verifyControlHistory = vi.fn(async () => 0);
    const check = (
      sql: NonNullable<
        Parameters<typeof checkNativeReleaseCandidate>[1]
      >['sql'] = fixture.db,
    ) =>
      checkNativeReleaseCandidate(primary, {
        sql,
        verifyControlHistory,
      });
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '1');
      vi.stubEnv('ALLRICE_NATIVE_ONCE_ENABLED', '1');
      runtimeRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'allrice-release-check-runtime-')),
      );
      vi.stubEnv('ALLRICE_DSH_RUNTIME_ROOT', runtimeRoot);
      vi.stubEnv('ALLRICE_EXECUTION_ROOT', join(runtimeRoot, 'executions'));
      // The release tools still pass these; they are reported, never required.
      vi.stubEnv(
        'ALLRICE_DSH_NEW_ROOT_ARTIFACT_ID',
        'sha256:' + 'b'.repeat(64),
      );
      vi.stubEnv('ALLRICE_CHECKED_DELIVERY_ARTIFACT_IDS', '["not-read"]');
      // Empty retired settings, as older compose files wrote them, are not settings.
      vi.stubEnv('ALLRICE_DSH_RETAINED_1_ROOT', '');
      vi.stubEnv('ALLRICE_DSH_ORIGIN_READER_2_APPROVAL_PATH', '');
      fixture = await createRuntimeFixtureDatabase({
        throughMigration,
      });
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    }, 120_000);
    afterAll(async () => {
      try {
        await fixture?.close();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await rm(runtimeRoot, { recursive: true, force: true });
        if (stateRoot) await rm(stateRoot, { recursive: true, force: true });
      }
    });

    it('passes with the stale release settings and reports them', async () => {
      expect(await check()).toEqual({
        journalContract: {
          current: 2,
          readsFrom: 1,
          highWater: 1,
          recorded: throughMigration === undefined,
        },
        contexts: {
          incompatibleChats: 0,
          incompatiblePins: 0,
          controlPartitions: 0,
          controlSessionsVerified: 0,
          controlSessionsInitializing: 0,
        },
        dEntry: { sessions: [], incompatible: 0, verified: 0 },
        ignoredSettings: [
          'ALLRICE_DSH_NEW_ROOT_ARTIFACT_ID',
          'ALLRICE_CHECKED_DELIVERY_ARTIFACT_IDS',
        ],
      });
    });

    itWithLatestSchema(
      'validates an optional sealed Host even with an empty D-entry inventory',
      async () => {
        await withCandidateBuild(
          fixture.db,
          async ({ check, seal, clearSeal }) => {
            const empty = { sessions: [], incompatible: 0, verified: 0 };
            // Legacy candidate with neither a private Host file nor a build seal.
            expect((await check()).dEntry).toEqual(empty);
            await seal();
            expect((await check()).dEntry).toEqual(empty);
            await seal({ employeeMaxRunning: 5 });
            expect((await check()).dEntry).toEqual(empty);
            await seal({ employeeMaxRunning: 6 });
            await expect(check()).rejects.toThrow(
              'vm_candidate_host_configuration',
            );
            await seal({ employeeIdleMs: 59_999 });
            await expect(check()).rejects.toThrow(
              'vm_candidate_host_configuration',
            );
            await seal({
              hostVmBudgetMiB: Math.max(
                4608,
                Math.floor(totalmem() / 1024 ** 2) + 1,
              ),
            });
            await expect(check()).rejects.toThrow('vm_candidate_memory_budget');
            await clearSeal();
            await expect(check()).rejects.toThrow(
              'vm_candidate_build_identity',
            );
          },
        );
      },
    );

    itWithLatestSchema(
      'verifies the account template and mount probe before any D-entry session exists',
      () => verifyCandidateAccountStartup(fixture.db, []),
    );

    itWithLatestSchema(
      'requires the sealed account Host and its startup files during the cutover freeze',
      () => verifyCandidateAccountStartup(fixture.db, [], 'frozen'),
    );

    it('refuses a non-empty retired setting and another generation', async () => {
      vi.stubEnv('ALLRICE_DSH_RETAINED_1_ROOT', '/retired/root');
      try {
        await expect(check()).rejects.toThrow(
          'DSH_NATIVE_ARTIFACT_RETIRED_SETTING ALLRICE_DSH_RETAINED_1_ROOT',
        );
      } finally {
        vi.stubEnv('ALLRICE_DSH_RETAINED_1_ROOT', '');
      }
      await expect(
        checkNativeReleaseCandidate(
          { ...primary, generation: 'dsh-0.1.5-rc.3-a4c74a9' },
          { sql: fixture.db, verifyControlHistory },
        ),
      ).rejects.toThrow('DSH_NATIVE_ARTIFACT_GENERATION');
    });

    itWithLatestSchema(
      'checks the live schema before the nullable birth column is applied',
      async () => {
        await fixture.db`alter table allrice_d_entry_employee_sessions rename birth_artifact to fixture_birth_artifact`;
        try {
          expect((await check()).dEntry.verified).toBe(0);
        } finally {
          await fixture.db`alter table allrice_d_entry_employee_sessions rename fixture_birth_artifact to birth_artifact`;
        }
      },
    );

    it('refuses a database whose journals are newer, or whose row is malformed', async () => {
      const rollback = Error('rollback contract probe');
      await expect(
        fixture.db.begin(async (tx) => {
          const set = (value: Record<string, unknown>) => tx`
        insert into allrice_runtime_metadata (key,value,updated_at)
        values (${NATIVE_JOURNAL_CONTRACT_KEY},${tx.json(value as never)},now())
        on conflict (key) do update set value=excluded.value`;
          await set({ highWater: 3 });
          await expect(
            check(tx as unknown as typeof fixture.db),
          ).rejects.toThrow('DSH_NATIVE_JOURNAL_CONTRACT_AHEAD');
          if (throughMigration) {
            await set({ highWater: 1, extra: true });
            await expect(
              check(tx as unknown as typeof fixture.db),
            ).rejects.toThrow('DSH_NATIVE_JOURNAL_CONTRACT_INVALID');
          } else {
            // 0218 rejects malformed values before a release checker can observe them.
            await expect(
              tx.savepoint(
                (sp) => sp`
          update allrice_runtime_metadata set value='{"highWater":2,"extra":true}'::jsonb
          where key=${NATIVE_JOURNAL_CONTRACT_KEY}`,
              ),
            ).rejects.toThrow('DSH_NATIVE_JOURNAL_CONTRACT_REGRESSION');
            await expect(
              tx.savepoint(
                (sp) => sp`
              update allrice_runtime_metadata set value='{"highWater":1}'::jsonb
              where key=${NATIVE_JOURNAL_CONTRACT_KEY}
            `,
              ),
            ).rejects.toThrow('DSH_NATIVE_JOURNAL_CONTRACT_REGRESSION');
          }
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    });

    it('passes pins under the runtime and employee-preview roots', async () => {
      for (const root of [
        runtimeRoot,
        join(process.env.ALLRICE_EXECUTION_ROOT!, 'platform-employee-tests'),
      ]) {
        const f = await runtimeTaskFixture(fixture.db);
        const chat = f.task.chatSessionId;
        await fixture.db`insert into allrice_native_session_bindings
        (native_session_id,organization_id,workspace_id,owner_id,context_kind,context_id,storage_context_key,storage_namespace,
         artifact_id,artifact_manifest_digest,distribution_generation,profile_id,first_run_id,first_job_id,first_attempt,binding_basis,root_origin_digest)
        select ${'dsh-' + chat},organization_id,workspace_id,owner_id,'chat',id,id::text,${join(root, chat, 'sessions')},
          ${primary.artifactId},${primary.artifactId},${primary.generation},'restricted',${f.task.runId},${f.worker.jobId},1,
          'approved_compatibility_reader',null
        from allrice_chat_sessions where id=${chat}`;
        // Born without a business origin: counted, never a release failure.
        expect((await check()).contexts.incompatibleChats).toBeGreaterThan(0);
        await fixture.db`update allrice_chat_sessions set archived_at=now() where id=${chat}`;
      }
    });

    it('refuses a pin outside the deployment storage roots, except an archived chat', async () => {
      const f = await runtimeTaskFixture(fixture.db);
      const chat = f.task.chatSessionId;
      await fixture.db`insert into allrice_native_session_bindings
      (native_session_id,organization_id,workspace_id,owner_id,context_kind,context_id,storage_context_key,storage_namespace,
       artifact_id,artifact_manifest_digest,distribution_generation,profile_id,first_run_id,first_job_id,first_attempt,binding_basis,root_origin_digest)
      select ${'dsh-' + chat},organization_id,workspace_id,owner_id,'chat',id,id::text,'/moved-runtime/sessions',
        ${primary.artifactId},${primary.artifactId},${primary.generation},'restricted',${f.task.runId},${f.worker.jobId},1,
        'approved_compatibility_reader',null
      from allrice_chat_sessions where id=${chat}`;
      await expect(check()).rejects.toThrow(
        'DSH_NATIVE_CONTEXT_STORAGE_MOVED 1',
      );
      await fixture.db`update allrice_chat_sessions set archived_at=now() where id=${chat}`;
      expect((await check()).contexts.incompatibleChats).toBe(0);
    });

    itWithLatestSchema(
      'omits a retired legacy root from stopped capture only with scoped purge evidence',
      async () => {
        const legacy = await createRuntimeFixtureDatabase({
          ownSchemaOnly: true,
        });
        const { db } = legacy;
        try {
          const f = await createRunAuthorityFixture(db, {
            configure: false,
            executionGeneration: '4.0',
          });
          await db.begin((tx) =>
            ensureGeneralEmployeeInstance(tx, f.assignment),
          );

          async function pinLegacyRoot(vmId: string) {
            const threadId = randomUUID();
            await db`insert into allrice_chat_sessions
              (id,organization_id,workspace_id,owner_id,employee_assignment_id,employee_version_id,title,execution_generation)
              values (${threadId},${f.org},${f.workspace},${f.user},${f.assignment},${f.version},'Retired legacy root','4.0')`;
            const claim = {
              schemaVersion: 1,
              identity: {
                organizationId: f.org,
                workspaceId: f.workspace,
                personId: f.user,
                employeeInstanceId: f.assignment,
                employeeRevision: 1,
                employeeVersionId: f.version,
                threadId,
              },
              host: {
                binding: {
                  organizationId: f.org,
                  personId: f.user,
                  vmId,
                  instanceId: randomUUID(),
                  leaseEpoch: 1,
                },
                bindingRef: randomUUID(),
                rosterDigest: digest('retired legacy roster'),
              },
              releaseRevision: randomUUID(),
              operationId: randomUUID(),
            };
            await db.begin(async (tx) => {
              await tx`update allrice_chat_sessions set d_entry_native_root_claim=${tx.json(claim)}
                where id=${threadId}`;
              await tx`update allrice_chat_sessions
                set d_entry_native_root=${tx.json({ ...claim, nativeSessionId: randomUUID() })},
                  archived_at=now() where id=${threadId}`;
            });
            return threadId;
          }
          const inspect = () => db.begin(inspectDEntryLegacyRoots);
          const recordPlatformPurge = (
            vmId: string,
            personId: string,
            organizationId = f.org,
          ) => db`
            insert into allrice_audit_events
              (organization_id,action,resource_type,resource_id,decision,reason,metadata)
            values (${organizationId},'person_vm.platform.purge-disk.succeeded','person_vm',${vmId},
              'recorded','disk retired',${db.json({ personId })})`;
          const deleteVm = randomUUID();
          const deletedThread = await pinLegacyRoot(deleteVm);
          const output = await mkdtemp(join(runtimeRoot, 'legacy-capture-'));

          await withCandidateBuild(db, async ({ check, capture, seal }) => {
            await seal({ employeeMaxRunning: 5 });
            await expect(inspect()).resolves.toMatchObject([
              {
                threadId: deletedThread,
                purged: false,
                checks: {
                  threadScope: true,
                  rootClaim: true,
                  retainedVm: false,
                },
              },
            ]);
            await expect(check('stopped')).rejects.toThrow(
              'business_reference_mismatch',
            );
            await expect(capture(output)).rejects.toThrow(
              'DSH_NATIVE_RESIGN_VM_ROSTER_CHANGED',
            );

            await recordPlatformPurge(deleteVm, randomUUID());
            await db`insert into person_vm_audit (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
              values (${deleteVm},${f.user},${f.org},${randomUUID()},'delete-disk','failed',1)`;
            await expect(inspect()).resolves.toMatchObject([{ purged: false }]);

            const otherOrg = randomUUID();
            await db`insert into allrice_organizations (id,slug,name)
              values (${otherOrg},${'org-' + otherOrg},'Other organization')`;
            await recordPlatformPurge(deleteVm, f.user, otherOrg);
            await db`insert into person_vm_audit (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
              values (${deleteVm},${f.user},${otherOrg},${randomUUID()},'delete-disk','succeeded',1)`;
            await expect(inspect()).resolves.toMatchObject([{ purged: false }]);

            await db`insert into person_vm_audit (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
              values (${deleteVm},${f.user},${f.org},${randomUUID()},'delete-disk','succeeded',1)`;
            await db`insert into person_virtual_machines (vm_id,person_id,organization_id,phase,disk_tier)
              values (${deleteVm},${f.user},${f.org},'stopped','warm')`;
            await expect(inspect()).resolves.toMatchObject([
              {
                threadId: deletedThread,
                purged: false,
                checks: { retainedVm: true },
              },
            ]);
            await db`delete from person_virtual_machines where vm_id=${deleteVm}`;

            const platformVm = randomUUID();
            const platformThread = await pinLegacyRoot(platformVm);
            const threads = [deletedThread, platformThread].sort();
            await recordPlatformPurge(platformVm, f.user);
            const rows = await inspect();
            expect(
              rows.map(({ threadId, purged }) => ({ threadId, purged })),
            ).toEqual(threads.map((threadId) => ({ threadId, purged: true })));
            const { dEntry } = await check('stopped');
            expect(dEntry.sessions).toHaveLength(2);
            expect(dEntry.sessions.map((row) => row.status)).toEqual([
              'purged_vm',
              'purged_vm',
            ]);
            const receipt = await capture(output);
            expect(JSON.parse(await readFile(receipt.path, 'utf8'))).toEqual({
              schemaVersion: 1,
              vms: [],
            });

            const malformed = await pinLegacyRoot('not-a-uuid');
            const row = (await inspect()).find(
              ({ threadId }) => threadId === malformed,
            );
            expect(row).toMatchObject({
              purged: false,
              checks: {
                threadScope: false,
                rootClaim: true,
                retainedVm: false,
              },
            });
          });
        } finally {
          await legacy.close();
        }
      },
      60_000,
    );

    itWithLatestSchema(
      'binds an unpinned legacy editor through the production source under the Worker birth gate',
      async () => {
        const editorFixture = await createRuntimeFixtureDatabase({
          ownSchemaOnly: true,
        });
        const { db } = editorFixture;
        vi.mocked(client.getDatabase).mockReturnValue(db);
        try {
          const f = await createRunAuthorityFixture(db, {
            configure: false,
            executionGeneration: '4.0',
          });
          const login = await createSession(f.user);
          const context = (await authenticateSession(login.token, {
            organizationId: f.org,
            workspaceId: f.workspace,
          }))!;
          await db.begin((tx) =>
            ensureGeneralEmployeeInstance(tx, f.assignment),
          );
          await db`insert into allrice_settings(scope_type,key,value)
          values ('system',${dEntryReleasePolicyKey},${db.json({
            revision: randomUUID(),
            defaultGeneration: '3.x',
            selections: [{ organizationId: f.org, personId: f.user }],
          })}) on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
          const selection = {
            workspaceId: f.workspace,
            employeeInstanceId: f.assignment,
            threadId: f.session,
          };
          const identity = await requireDEntryNativeIdentity(
            context,
            selection,
          );
          const binding = {
            organizationId: f.org,
            personId: f.user,
            vmId: randomUUID(),
            instanceId: randomUUID(),
            leaseEpoch: 1,
          };
          await db`insert into person_virtual_machines
          (person_id,organization_id,vm_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${f.user},${f.org},${binding.vmId},'running','warm',true,${binding.instanceId},1,'{}')`;
          const endpoint = {
            workspaceId: f.workspace,
            employeeInstanceId: f.assignment,
            employeeRevision: identity.employeeRevision,
            employeeVersionId: identity.employeeVersionId,
            guestPort: 34000,
            hostPort: 34010,
          };
          const signal = AbortSignal.timeout(10_000);
          const nativeSessionId = randomUUID();
          const native = vi.fn(async () => ({
            ok: true,
            value: { sessionId: nativeSessionId },
          }));
          const proof = {
            birthGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
            artifactId: digest('legacy running Guest'),
          };
          const owner: ResolvedDEntryNativeOwner = {
            receipt: {
              binding,
              rosterDigest: digest('legacy roster'),
              endpoints: [endpoint],
            },
            endpoint,
            bindingRef: randomUUID(),
            revoked: signal,
            assertCurrent: vi.fn(async () => {}),
            readSessions: vi.fn(),
            acquirePrincipal: vi.fn(),
            controlReady: () => true,
            readGuestBirthArtifact: vi.fn(async () => proof),
          };
          type Input = Parameters<typeof installProductionDEntrySource>[0];
          const source = installProductionDEntrySource({
            startup: {
              catalog: () => ({ ...owner, owner: { createRootFor: native } }),
              ensureVerifiedEditor: async () => signal,
              assertVerifiedEditor: () => signal,
              assertAuthenticatedGroup: () => signal,
              installStartingEditorProof: () => () => {},
            } as unknown as Input['startup'],
            admission: {
              participant: () => ({ participant: 'entry' }),
              admit: async () => ({ binding, disposition: 'queued', signal }),
              activate: (async (_permit, action, caller) =>
                action(caller)) satisfies Input['admission']['activate'],
              finish: async () => {},
            } as unknown as Input['admission'],
            lifetime: signal,
            resolveSendRoute: vi.fn(),
          });
          const previousRole = process.env.ALLRICE_SERVICE_ROLE;
          vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
          try {
            const prepare = currentDEntryNativeDataPort()!.prepareEditorRoot!;
            const open = {
              context,
              identity,
              assertCurrent: async () => {},
              signal,
            };
            await expect(
              prepare({
                ...open,
                owner: { ...owner, readGuestBirthArtifact: undefined },
              }),
            ).rejects.toThrow('DSH_NATIVE_D_ENTRY_CONTEXT_INCOMPATIBLE');
            expect(native).not.toHaveBeenCalled();
            await expect(prepare({ ...open, owner })).resolves.toMatchObject({
              vmId: binding.vmId,
              rootNativeSessionId: nativeSessionId,
            });
            expect(native).toHaveBeenCalledOnce();
            expect(
              await db`select d_entry_native_root->'birthArtifact' as birth
            from allrice_chat_sessions where id=${f.session}`,
            ).toEqual([{ birth: proof }]);
          } finally {
            vi.stubEnv('ALLRICE_SERVICE_ROLE', previousRole);
            await source.close();
          }
        } finally {
          vi.mocked(client.getDatabase).mockReturnValue(fixture.db);
          await editorFixture.close();
        }
      },
      30_000,
    );

    itWithLatestSchema(
      'validates exact 0262 root and child journals from VM storage, with fenced historical births',
      async () => {
        const { db } = fixture;
        const f = await createRunAuthorityFixture(db, { configure: false });
        await db`update allrice_chat_sessions set archived_at=now() where id=${f.session}`;
        const login = await createSession(f.user);
        const context = (await authenticateSession(login.token, {
          organizationId: f.org,
          workspaceId: f.workspace,
        }))!;
        const employee = await createEmployeeInstance(context, {
          expectedOwnerId: f.user,
          workspaceId: f.workspace,
          requestId: randomUUID(),
          profile: { name: 'Native retention fixture' },
        });
        const thread = await createChatSession(
          context,
          {
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            title: 'Retained account chat',
          },
          { executionGeneration: '4.0' },
        );
        const vmId = randomUUID();
        const target = {
          organizationId: f.org,
          workspaceId: f.workspace,
          personId: f.user,
          vmId,
          threadId: thread.id,
          employeeInstanceId: employee.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + employee.id,
        };
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            employee.id,
            employee.revision,
            employee.source.employeeVersionId,
          ),
          employeeRevision: employee.revision,
          employeeVersionId: employee.source.employeeVersionId,
        };
        const root = {
          ...target,
          preset,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
        };
        const child = {
          ...root,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: root.nativeSessionId,
        };
        const artifact = {
          birthGeneration: olderBirth,
          artifactId: digest('historical verified Guest artifact fixture'),
        };
        await db`insert into person_virtual_machines
          (person_id,organization_id,vm_id,phase,disk_tier)
          values (${f.user},${f.org},${vmId},'stopped','warm')`;
        await db.begin(async (tx) => {
          expect(
            await claimDEntryEmployeeSessionRoot(tx, target, {
              ...preset,
              instructions: 'Immutable test instructions',
            }),
          ).toBeTruthy();
          await pinDEntryEmployeeSession(tx, root, artifact);
          // A pre-0290 child still has no persisted birth artifact.
          await pinDEntryEmployeeSession(tx, child);
        });
        await expect(
          readDEntryEmployeeSessionOrigin(
            {
              ...root,
              organizationId: randomUUID(),
            },
            db,
          ),
        ).resolves.toBeNull();
        vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
        try {
          await expect(
            readDEntryEmployeeSessionOrigin(root, db),
          ).resolves.toMatchObject({ binding: root });
          await expect(
            readDEntryEmployeeSessionOrigin(child, db),
          ).rejects.toThrow('DSH_NATIVE_D_ENTRY_CONTEXT_INCOMPATIBLE');
        } finally {
          vi.stubEnv('ALLRICE_SERVICE_ROLE', undefined);
        }
        await expect(
          db.begin(async (tx) => {
            return pinDEntryEmployeeSession(tx, root, {
              ...artifact,
              artifactId: digest('wrong birth'),
            });
          }),
        ).rejects.toThrow('DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_CONFLICT');
        await expect(db`update allrice_d_entry_employee_sessions set birth_artifact=${db.json(artifact)}
          where vm_id=${vmId} and native_session_id=${child.nativeSessionId}`).rejects.toThrow(
          'D entry employee origin is immutable',
        );

        const vmRoot = join(runtimeRoot, vmId);
        const vmDiskRoot = join(runtimeRoot, 'vm-disk-pool');
        const sourcePath = join(vmDiskRoot, 'warm', vmId + '.sparseimage');
        await mkdir(join(vmDiskRoot, 'warm'), { recursive: true });
        await writeFile(sourcePath, 'Test retained VM image');
        const sourceImage = await dEntrySourceImageIdentity(sourcePath);
        const workDisk = {
          hostPath: join(vmDiskRoot, 'mounts', vmId, 'work-4.1.ext4'),
          inode: '123',
          accountImage: { inode: '456', volumeUuid: randomUUID() },
        };
        const ref = JSON.stringify({
          vmId,
          organizationId: f.org,
          personId: f.user,
          launch: { workDisk },
        });
        await mkdir(join(vmRoot, 'microsandbox'), { recursive: true });
        await writeFile(
          join(vmRoot, 'microsandbox/allrice-readonly-dsh.json'),
          ref,
        );
        const artifactSha256 = artifact.artifactId.slice(7);
        const descriptor = JSON.stringify({
          kind: 'allrice-dsh-readonly-directory-v2',
          dshVersion: '0.2.1-rc.2',
          artifactSha256,
          guestDirectory: '/opt/allrice/dsh/' + artifactSha256,
        });
        const originalVmReference = JSON.stringify({
          vmId,
          organizationId: f.org,
          personId: f.user,
          artifactSha256,
          descriptorSha256: digest(descriptor).slice(7),
        });
        const birthProof = join(vmRoot, 'birth', artifactSha256);
        await mkdir(birthProof, { recursive: true });
        await writeFile(
          join(birthProof, 'allrice-readonly-dsh.json'),
          originalVmReference,
        );
        await writeFile(join(birthProof, 'descriptor.json'), descriptor);
        const readerRoot = join(
          vmRoot,
          'work/.allrice-host-private/dsh/sessions',
        );
        const workspacePath = join(
          vmRoot,
          'work/.allrice-host-private/dsh/storages/workspace.json',
        );
        const runtimeEntrypoint = join(
          import.meta.dirname,
          '../../dsh/allrice-jsonrpc-runtime.mjs',
        );
        const require = createRequire(runtimeEntrypoint);
        const fromBase = createRequire(
          require.resolve('@deepseek-ai/dsh-base/package.json'),
        );
        const { JsonStorageBackend } = await import(
          pathToFileURL(fromBase.resolve('@deepseek-ai/dsh-storage-json')).href
        );
        const writeWorkspace = async (
          archived: boolean,
          nativeSessionId = root.nativeSessionId,
          extraRoot?: typeof root,
        ) => {
          const storage = new JsonStorageBackend(join(workspacePath, '..'));
          try {
            const unit = await storage.kv.open(
              descriptorOf(workspaceDomainSpec),
            );
            const roots = [
              { ...root, nativeSessionId },
              ...(extraRoot ? [extraRoot] : []),
            ];
            await unit.setGlobal({
              initialized: true,
              workspaceIds: roots.map(
                ({ nativeWorkspaceId }) => nativeWorkspaceId,
              ),
              archivedSessionIds: archived ? [root.nativeSessionId] : [],
            });
            const now = new Date().toISOString();
            for (const item of roots) {
              await unit.putRecord('workspaces', item.nativeWorkspaceId, {
                path: item.cwd,
                title: 'Retained account chat',
                sessionIds: [item.nativeSessionId],
                createdAt: now,
                updatedAt: now,
              });
            }
          } finally {
            await storage.close();
          }
        };
        await writeWorkspace(false);
        const promptScope = randomUUID();
        const promptRequest = randomUUID();
        const messageIdentity = {
          organizationId: f.org,
          workspaceId: f.workspace,
          personId: f.user,
          employeeInstanceId: employee.id,
          threadId: thread.id,
        };
        const message = createUserMessage({
          content: [
            {
              type: 'text',
              text: 'This was durably admitted under the older artifact.',
            },
          ],
          source: {
            kind: 'user',
            rpcId: promptRequest,
            principal: {
              kind: 'allrice-d-entry',
              scopeId: promptScope,
              identity: messageIdentity,
            },
          } as Parameters<typeof createUserMessage>[0]['source'],
        });
        const writeJournals = async (
          journals: {
            session: typeof root | typeof child;
            events?: readonly SessionEvent[];
            inherited?: number;
          }[],
        ) => {
          const ctx = new Context();
          try {
            await ctx.plugin(persistence, { root: readerRoot }).await();
            const journal = ctx.get('sessionPersistence') as SessionPersistence;
            for (const { session: item, events, inherited = 0 } of journals) {
              const seeded = inherited > 0;
              await using writer = await journal.create(
                {
                  id: SessionId(item.nativeSessionId),
                  cwd: item.cwd,
                  agentPreset: item.preset.agentPreset,
                  createdAt: Date.now(),
                  version: SESSION_FORMAT_VERSION,
                  isSeeded: seeded,
                  ...(item.parentNativeSessionId && {
                    origin: 'subagent' as const,
                    parentSession: SessionId(item.parentNativeSessionId),
                  }),
                },
                seeded
                  ? { inheritedEventCount: SessionLogOffset(inherited) }
                  : undefined,
              );
              if (events?.length) await writer.append(events);
              await writer.flush();
            }
          } finally {
            await ctx.fiber.dispose();
          }
        };
        const writeRetainedJournals = (
          events: readonly SessionEvent[],
          inherited = 0,
        ) =>
          writeJournals([
            { session: root, events, inherited },
            { session: child },
          ]);
        async function readRetainedJournal(id: string, signal?: AbortSignal) {
          const ctx = new Context();
          try {
            await ctx.plugin(persistence, { root: readerRoot }).await();
            const journal = ctx.get('sessionPersistence') as SessionPersistence;
            await using reader = await journal.open(SessionId(id), 'read', {
              signal,
            });
            const { events } = await reader.read(0, undefined, { signal });
            return { events, inheritedEventCount: reader.inheritedEventCount };
          } finally {
            await ctx.fiber.dispose();
          }
        }
        function finishedTurn(
          input: UserMessage,
          start: number,
          turn: number,
          answer: string,
        ): SessionEvent[] {
          const time = Date.now();
          const step = { turn, step: 1 };
          const block = { type: 'text', text: answer } as const;
          return [
            {
              type: 'turn/start',
              seq: SessionSeq(start),
              time,
              data: { turn },
            },
            {
              type: 'user/message',
              seq: SessionSeq(start + 1),
              time,
              data: input,
              surfaceOp: 'append',
            },
            {
              type: 'step/start',
              seq: SessionSeq(start + 2),
              time,
              data: step,
            },
            {
              type: 'assistant/message',
              seq: SessionSeq(start + 3),
              time,
              surfaceOp: 'append',
              data: {
                ...step,
                message: createAssistantMessage({
                  source: { provider: 'fixture', model: 'fixture' },
                  content: [block],
                }),
                stream: [
                  {
                    type: 'chunk',
                    time,
                    chunk: { type: 'block-start', index: 0, blockType: 'text' },
                  },
                  {
                    type: 'chunk',
                    time,
                    chunk: { type: 'block-end', index: 0, block },
                  },
                  {
                    type: 'chunk',
                    time,
                    chunk: { type: 'finish', reason: { kind: 'stop' } },
                  },
                ],
              },
            },
            { type: 'step/end', seq: SessionSeq(start + 4), time, data: step },
            {
              type: 'turn/end',
              seq: SessionSeq(start + 5),
              time,
              data: { turn, reason: { kind: 'completed' } },
            },
          ];
        }
        function memberStop(
          seq: number,
          attemptId: string,
          messageId: string,
          turnStart: number | null,
        ): SessionEvent {
          // An ignorable plugin record is exposed by the JSONL reader.
          return {
            type: dEntryMemberCancelRecord,
            ignorable: true,
            seq: SessionSeq(seq),
            time: seq,
            data: {
              attemptId,
              messageId,
              turnStart,
            } satisfies ContractExports.DEntryMemberCancelRecord,
          } as unknown as SessionEvent;
        }
        await writeRetainedJournals([
          {
            type: 'agent/inbox/spliced',
            data: { target: 'next-turn', start: 0, inserted: [message] },
            seq: SessionSeq(0),
            time: Date.now(),
          },
        ]);
        const launch = vi
          .spyOn(NativeArtifact, 'currentDshNativeLaunch')
          .mockReturnValue({
            ...primary,
            version: DSH_INSTALLED_DISTRIBUTION.version,
            command: process.execPath,
            args: [runtimeEntrypoint],
            profile: '',
          });
        try {
          const execution = randomUUID();
          const hostGeneration = randomUUID();
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
            values (${f.user},${f.org},${execution},${hostGeneration},${vmId},${root.nativeSessionId},'accepted',${message.id},0)`;
          let storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          const inspect = async (
            originDigest: string,
            organizationId = f.org,
            provenGeneration: string = olderBirth,
            liveRetention = false,
          ) => {
            const bytes = JSON.stringify({
              schemaVersion: 1,
              vms: [
                {
                  vmId,
                  organizationId,
                  personId: f.user,
                  referenceDigest: digest(ref),
                  sourceImage,
                  workDiskDigest: nativeRootDigest(workDisk),
                  nativeStorageDigests: { [vmId + '/account']: storageDigest },
                  recoveredBirths: [
                    {
                      ...artifact,
                      originDigest,
                      birthGeneration: provenGeneration,
                      vmReferenceDigest: digest(originalVmReference),
                    },
                  ],
                },
              ],
            });
            const receipt = join(runtimeRoot, 'vm-capture.json');
            await writeFile(receipt, bytes);
            expect(() =>
              readDEntryNativeRetentionManifest(
                receipt,
                digest('changed manifest'),
              ),
            ).toThrow('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_DIGEST');
            return checkNativeReleaseCandidate(primary, {
              sql: db,
              dEntryRetention: readDEntryNativeRetentionManifest(
                receipt,
                digest(bytes),
              ),
              verifyControlHistory,
              vmDiskRoot,
              liveRetention,
            });
          };
          async function withJournals(
            journals: Parameters<typeof writeJournals>[0],
            check: () => Promise<void>,
          ) {
            const saved = join(runtimeRoot, 'original-retained-journals');
            await rename(readerRoot, saved);
            try {
              await writeJournals(journals);
              storageDigest = await digestDEntryNativeStorage(
                readerRoot,
                workspacePath,
              );
              await check();
            } finally {
              await rm(readerRoot, { recursive: true, force: true });
              await rename(saved, readerRoot);
              storageDigest = await digestDEntryNativeStorage(
                readerRoot,
                workspacePath,
              );
            }
          }
          await expect(inspect(digest('unrelated origin'))).rejects.toThrow(
            'missing_birth_generation',
          );
          await expect(
            inspect(nativeRootDigest(child), randomUUID()),
          ).rejects.toThrow('DSH_NATIVE_D_ENTRY_BIRTH_ARTIFACT_MISMATCH');
          await expect(
            inspect(nativeRootDigest(child), f.org, primary.generation),
          ).rejects.toThrow('DSH_NATIVE_D_ENTRY_BIRTH_GENERATION_MISMATCH');
          const receipt = await inspect(nativeRootDigest(child));
          expect(receipt.contexts.incompatibleChats).toBe(0);
          expect(receipt.dEntry).toMatchObject({
            incompatible: 0,
            verified: 2,
          });
          expect(receipt.dEntry.sessions).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                nativeSessionId: child.nativeSessionId,
                parentNativeSessionId: root.nativeSessionId,
                birthGeneration: olderBirth,
                runtimeGeneration: primary.generation,
                checks: expect.objectContaining({
                  nativeHistory: true,
                  vmStorageRoot: true,
                  parentNativeSession: true,
                }),
              }),
            ]),
          );
          // A native fork can name the same parent without being a subagent.
          const fork = { ...child, nativeSessionId: randomUUID() };
          const forkContext = new Context();
          try {
            await forkContext.plugin(persistence, { root: readerRoot }).await();
            const journal = forkContext.get(
              'sessionPersistence',
            ) as SessionPersistence;
            await using writer = await journal.create({
              id: SessionId(fork.nativeSessionId),
              version: SESSION_FORMAT_VERSION,
              createdAt: Date.now(),
              cwd: fork.cwd,
              agentPreset: preset.agentPreset,
              parentSession: SessionId(root.nativeSessionId),
              isSeeded: false,
            });
            await writer.flush();
          } finally {
            await forkContext.fiber.dispose();
          }
          await db.begin((tx) => pinDEntryEmployeeSession(tx, fork, artifact));
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_session_identity',
          );
          await db`delete from allrice_d_entry_employee_sessions
            where vm_id=${vmId} and native_session_id=${fork.nativeSessionId}`;
          await db`insert into allrice_d_entry_task_quotas(person_id) values (${f.user}) on conflict do nothing`;
          const attemptId = randomUUID();
          const instanceId = randomUUID();
          const steer = randomUUID();
          await db`insert into allrice_d_entry_task_queue
            (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
             thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
             native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,native_receipt_id,native_message_id,native_cursor)
            values (${steer},300,300,${f.user},${f.org},${f.workspace},${employee.id},${thread.id},${vmId},
              ${root.nativeSessionId},'prompt','wrong-steer-request',${context.sessionId},
              ${db.json({ steeredInto: { messageId: message.id, cursor: 0, taskId: randomUUID() } })},
              'succeeded',${attemptId},'dispatch',${instanceId},1,${hostGeneration},${message.id},${message.id},0)`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_steer_receipt',
          );
          await db`delete from allrice_d_entry_task_queue where id=${steer}`;
          const goalId = GoalId(randomUUID());
          const goalInput = createUserMessage({
            content: [{ type: 'text', text: 'The first admitted Goal round.' }],
            source: { kind: 'goal', goalId, revision: 1, round: 1 },
          });
          const goalContext = new Context();
          try {
            await goalContext.plugin(persistence, { root: readerRoot }).await();
            const journal = goalContext.get(
              'sessionPersistence',
            ) as SessionPersistence;
            await using writer = await journal.open(
              SessionId(root.nativeSessionId),
              'write',
            );
            const time = Date.now();
            await writer.append([
              {
                type: 'turn/start',
                seq: SessionSeq(1),
                time,
                data: { turn: 1 },
              },
              {
                type: 'user/message',
                seq: SessionSeq(2),
                time,
                data: goalInput,
                surfaceOp: 'append',
              },
              {
                type: 'turn/end',
                seq: SessionSeq(3),
                time,
                data: { turn: 1, reason: { kind: 'completed' } },
              },
            ]);
            await writer.flush();
          } finally {
            await goalContext.fiber.dispose();
          }
          const goal = randomUUID();
          const round = {
            scope: {
              host: {
                organizationId: f.org,
                personId: f.user,
                vmId,
                instanceId,
                leaseEpoch: 1,
                generation: hostGeneration,
              },
              nativeSessionId: root.nativeSessionId,
              employeeInstanceId: employee.id,
              loginSessionId: context.sessionId,
              executionId: goal,
              attemptId,
            },
            goalId,
            revision: 1,
            round: 1,
            messageId: goalInput.id,
            cursor: 2,
            nativeTurn: 1,
            nativeTurnStartSequence: 1,
            receiptId: randomUUID(),
            runId: randomUUID(),
          };
          const goalEvidence = (rounds: unknown[]) =>
            db.json({ goal: { rounds } } as never);
          await db`insert into allrice_d_entry_task_queue
            (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
             thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
             native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,native_receipt_id,native_message_id,native_cursor)
            values (${goal},301,301,${f.user},${f.org},${f.workspace},${employee.id},${thread.id},${vmId},
              ${root.nativeSessionId},'goal','stored-goal-request',${context.sessionId},${goalEvidence([round])},
              'succeeded',${attemptId},'dispatch',${instanceId},1,${hostGeneration},${round.receiptId},${goalInput.id},2)`;
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set input=${goalEvidence([
            round,
            {
              ...round,
              round: 2,
              messageId: randomUUID(),
              cursor: 5,
              nativeTurn: 2,
              nativeTurnStartSequence: 4,
            },
          ])} where id=${goal}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_goal_receipt',
          );
          await db`delete from allrice_d_entry_task_queue where id=${goal}`;
          const ordinary = randomUUID();
          await db`insert into allrice_d_entry_task_queue
            (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
             thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
             native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,native_receipt_id,native_message_id,native_cursor)
            values (${ordinary},302,302,${f.user},${f.org},${f.workspace},${employee.id},${thread.id},${vmId},
              ${root.nativeSessionId},'prompt',${promptRequest},${context.sessionId},
              '{}','succeeded',${promptScope},'dispatch',${instanceId},1,${hostGeneration},${message.id},${message.id},0)`;
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
            values (${f.user},${f.org},${ordinary},${hostGeneration},${vmId},${root.nativeSessionId},'accepted',${message.id},1)`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set native_cursor=1 where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_task_queue set native_cursor=0,native_attempt_id=${randomUUID()}
            where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_task_queue set native_attempt_id=${promptScope} where id=${ordinary}`;
          await db`update allrice_d_entry_task_queue set workspace_id=${randomUUID()}
            where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_scope',
          );
          await db`update allrice_d_entry_task_queue set workspace_id=${f.workspace},organization_id=${randomUUID()}
            where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_scope',
          );
          await db`update allrice_d_entry_task_queue set organization_id=${f.org} where id=${ordinary}`;
          await db`update allrice_d_entry_task_queue set native_session_id=${randomUUID()} where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_receipt_origin_missing',
          );
          await db`update allrice_d_entry_task_queue set native_session_id=${root.nativeSessionId} where id=${ordinary}`;

          const steerRequest = randomUUID();
          const wrongSteerRequest = randomUUID();
          const ambiguousSteerRequest = randomUUID();
          const steerMessage = (
            steerTargetMessageId: string | undefined,
            requestId: string,
            interruptedSteer?: string,
          ) =>
            createUserMessage({
              content: [{ type: 'text', text: 'An admitted steer.' }],
              source: {
                kind: 'user',
                rpcId: requestId,
                principal: {
                  kind: 'allrice-d-entry',
                  scopeId: attemptId,
                  ...(steerTargetMessageId && { steerTargetMessageId }),
                  ...(interruptedSteer && { interruptedSteer }),
                  identity: messageIdentity,
                },
              } as Parameters<typeof createUserMessage>[0]['source'],
            });
          const rightTarget = steerMessage(message.id, steerRequest);
          const wrongTarget = steerMessage(randomUUID(), wrongSteerRequest);
          const ambiguousSteers = [
            steerMessage(message.id, ambiguousSteerRequest),
            steerMessage(message.id, ambiguousSteerRequest),
          ];
          const unmatchedPrincipals = [
            undefined,
            ...Object.keys(messageIdentity).map((field) => ({
              ...messageIdentity,
              [field]: randomUUID(),
            })),
          ].map((identity, index) => {
            const requestId = randomUUID();
            const scopeId = randomUUID();
            return {
              requestId,
              scopeId,
              cursor: 6 + index,
              input: createUserMessage({
                content: [
                  {
                    type: 'text',
                    text: 'An acceptance with mismatched source.',
                  },
                ],
                source: {
                  kind: 'user',
                  rpcId: requestId,
                  principal: {
                    kind: 'allrice-d-entry',
                    scopeId,
                    ...(identity && { identity }),
                  },
                } as Parameters<typeof createUserMessage>[0]['source'],
              }),
            };
          });
          const repeatedCursor =
            6 + unmatchedPrincipals.length + ambiguousSteers.length;
          const deliveredOnlyCursor = repeatedCursor + 1;
          const conflictCursor = deliveredOnlyCursor + 1;
          const delegationCursor = conflictCursor + 2;
          const newInput = (requestId: string, scopeId: string) =>
            createUserMessage({
              content: [
                { type: 'text', text: 'One original source and scope.' },
              ],
              source: {
                kind: 'user',
                rpcId: requestId,
                principal: {
                  kind: 'allrice-d-entry',
                  scopeId,
                  identity: messageIdentity,
                },
              } as Parameters<typeof createUserMessage>[0]['source'],
            });
          const deliveredScope = randomUUID();
          const deliveredRequest = randomUUID();
          const deliveredOnly = newInput(deliveredRequest, deliveredScope);
          const conflictScope = randomUUID();
          const conflictRequest = randomUUID();
          const originalConflict = newInput(conflictRequest, conflictScope);
          const corruptedConflict = createUserMessage({
            content: originalConflict.content,
            source: {
              kind: 'user',
              rpcId: conflictRequest,
              principal: {
                kind: 'allrice-d-entry',
                scopeId: conflictScope,
                identity: { ...messageIdentity, workspaceId: randomUUID() },
              },
            } as Parameters<typeof createUserMessage>[0]['source'],
          });
          const delegationScope = randomUUID();
          const delegationRequest = 'a'.repeat(64);
          const delegationInput = newInput(delegationRequest, delegationScope);
          const changedSteers = ['changed', 'missing'].map((change, index) => {
            const requestId = randomUUID();
            const original = steerMessage(message.id, requestId);
            return {
              original,
              requestId,
              cursor: delegationCursor + 3 + index * 2,
              consumed: {
                ...steerMessage(
                  change === 'changed' ? randomUUID() : undefined,
                  requestId,
                ),
                id: original.id,
              },
            };
          });
          const ambiguousDelegationRequest = 'b'.repeat(64);
          const ambiguousDelegations = [0, 1].map(() =>
            newInput(ambiguousDelegationRequest, randomUUID()),
          );
          const ambiguousDelegationCursor = delegationCursor + 7;
          const afterSplices =
            ambiguousDelegationCursor + ambiguousDelegations.length;
          const retainedPrompt = finishedTurn(
            message,
            afterSplices,
            2,
            'Retained prompt reply',
          );
          const retainedTurns = [
            ...retainedPrompt,
            ...finishedTurn(
              delegationInput,
              afterSplices + retainedPrompt.length,
              3,
              'Retained delegation reply',
            ),
          ];
          const steering = new Context();
          try {
            await steering.plugin(persistence, { root: readerRoot }).await();
            const journal = steering.get(
              'sessionPersistence',
            ) as SessionPersistence;
            await using writer = await journal.open(
              SessionId(root.nativeSessionId),
              'write',
            );
            await writer.append(
              [rightTarget, wrongTarget].map((input, index) => ({
                type: 'agent/inbox/spliced' as const,
                seq: SessionSeq(4 + index),
                time: Date.now(),
                data: {
                  target: 'next-step' as const,
                  start: index,
                  inserted: [input],
                },
              })),
            );
            await writer.append(
              unmatchedPrincipals.map(({ cursor, input }) => ({
                type: 'agent/inbox/spliced' as const,
                seq: SessionSeq(cursor),
                time: Date.now(),
                data: {
                  target: 'next-turn' as const,
                  start: 0,
                  inserted: [input],
                },
              })),
            );
            await writer.append(
              ambiguousSteers.map((input, index) => ({
                type: 'agent/inbox/spliced' as const,
                seq: SessionSeq(6 + unmatchedPrincipals.length + index),
                time: Date.now(),
                data: {
                  target: 'next-step' as const,
                  start: index,
                  inserted: [input],
                },
              })),
            );
            await writer.append([
              {
                type: 'agent/inbox/spliced',
                seq: SessionSeq(repeatedCursor),
                time: Date.now(),
                data: {
                  target: 'next-turn',
                  start: unmatchedPrincipals.length,
                  removedCount: 1,
                  inserted: [message],
                },
              },
            ]);
            await writer.append([
              {
                type: 'user/message',
                seq: SessionSeq(deliveredOnlyCursor),
                data: deliveredOnly,
                surfaceOp: 'append',
                time: Date.now(),
              },
              {
                type: 'agent/inbox/spliced',
                seq: SessionSeq(conflictCursor),
                data: {
                  target: 'next-turn',
                  start: 0,
                  inserted: [originalConflict],
                },
                time: Date.now(),
              },
              {
                type: 'user/message',
                seq: SessionSeq(conflictCursor + 1),
                data: { ...corruptedConflict, id: originalConflict.id },
                surfaceOp: 'append',
                time: Date.now(),
              },
              {
                type: 'agent/inbox/spliced',
                seq: SessionSeq(delegationCursor),
                data: {
                  target: 'next-turn',
                  start: 0,
                  inserted: [delegationInput],
                },
                time: Date.now(),
              },
              {
                type: 'agent/inbox/spliced',
                seq: SessionSeq(delegationCursor + 1),
                time: Date.now(),
                data: {
                  target: 'next-turn',
                  start: 0,
                  inserted: [delegationInput],
                },
              },
              {
                type: 'agent/inbox/spliced',
                seq: SessionSeq(delegationCursor + 2),
                time: Date.now(),
                data: {
                  target: 'next-step',
                  start: 0,
                  inserted: [
                    {
                      ...steerMessage(message.id, steerRequest, steer),
                      id: rightTarget.id,
                    },
                  ],
                },
              },
            ]);
            for (const { original, consumed, cursor } of changedSteers) {
              await writer.append([
                {
                  type: 'agent/inbox/spliced',
                  seq: SessionSeq(cursor),
                  time: Date.now(),
                  data: { target: 'next-step', start: 0, inserted: [original] },
                },
                {
                  type: 'user/message',
                  seq: SessionSeq(cursor + 1),
                  time: Date.now(),
                  surfaceOp: 'append',
                  data: consumed,
                },
              ]);
            }
            await writer.append(
              ambiguousDelegations.map((input, index) => ({
                type: 'agent/inbox/spliced' as const,
                seq: SessionSeq(ambiguousDelegationCursor + index),
                time: Date.now(),
                data: {
                  target: 'next-turn' as const,
                  start: 0,
                  inserted: [input],
                },
              })),
            );
            await writer.append(retainedTurns);
            await writer.flush();
          } finally {
            await steering.fiber.dispose();
          }
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          const steeredInto = (cursor: number, id: string) =>
            db.json({
              steeredInto: { messageId: id, cursor, taskId: ordinary },
            });
          const steerLogin = await createSession(f.user);
          const steerContext = await authenticateSession(steerLogin.token, {
            organizationId: f.org,
            workspaceId: f.workspace,
          });
          if (
            !steerContext?.sessionId ||
            steerContext.sessionId === context.sessionId
          )
            throw Error('Missing second Steer login');
          const admitSteer = (requestId: string, malformed = false) =>
            db`update allrice_d_entry_task_queue set input=${db.json({
              admittedSteers: [
                {
                  taskId: steer,
                  requestId,
                  scopeId: attemptId,
                  loginSessionId: steerContext.sessionId,
                },
                ...(malformed ? [{ requestId }] : []),
              ],
            })} where id=${ordinary}`;
          await admitSteer(steerRequest);
          await db`insert into allrice_d_entry_task_queue
            (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
             thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
             native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,native_receipt_id,native_message_id,native_cursor)
            values (${steer},303,303,${f.user},${f.org},${f.workspace},${employee.id},${thread.id},${vmId},
              ${root.nativeSessionId},'prompt',${steerRequest},${context.sessionId},${steeredInto(4, rightTarget.id)},
              'succeeded',${attemptId},'dispatch',${instanceId},1,${hostGeneration},${rightTarget.id},${rightTarget.id},4)`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await admitSteer(steerRequest, true);
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_steer_receipt',
          );
          for (const { requestId, original, cursor } of changedSteers) {
            await admitSteer(requestId);
            await db`update allrice_d_entry_task_queue set request_id=${requestId},input=${steeredInto(cursor, original.id)},
              native_cursor=${cursor},native_message_id=${original.id} where id=${steer}`;
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              'native_history_steer_receipt',
            );
          }
          await db`update allrice_d_entry_task_queue set request_id=${steerRequest},input=${steeredInto(4, rightTarget.id)},
            native_cursor=4,native_message_id=${rightTarget.id} where id=${steer}`;
          await db`update allrice_d_entry_task_queue set input='{}' where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_steer_receipt',
          );
          await admitSteer(wrongSteerRequest);
          await db`update allrice_d_entry_task_queue set request_id=${wrongSteerRequest},input=${steeredInto(5, wrongTarget.id)},
            native_cursor=5,native_message_id=${wrongTarget.id} where id=${steer}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_steer_receipt',
          );
          const ambiguityCursor = 6 + unmatchedPrincipals.length;
          await admitSteer(ambiguousSteerRequest);
          await db`update allrice_d_entry_task_queue
            set request_id=${ambiguousSteerRequest},
              input=${steeredInto(ambiguityCursor, ambiguousSteers[0]!.id)},
              native_cursor=${ambiguityCursor},native_message_id=${ambiguousSteers[0]!.id} where id=${steer}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_steer_receipt',
          );
          await db`delete from allrice_d_entry_task_queue where id=${steer}`;
          const setFence = (
            id: string,
            cursor: number,
          ) => db`update allrice_d_entry_account_execution_fences
            set message_id=${id},cursor=${cursor} where execution_id=${ordinary}`;
          const setFenceStage = (stage: 'accepted' | 'finished') =>
            db`update allrice_d_entry_account_execution_fences set stage=${stage}
              where execution_id=${ordinary} and generation=${hostGeneration}`;
          await setFence(rightTarget.id, 4);
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );

          async function selectAccepted(
            input: Pick<typeof message, 'id'>,
            requestId: string,
            scopeId: string,
            cursor: number,
          ) {
            await setFence(input.id, cursor);
            await db`update allrice_d_entry_task_queue set request_id=${requestId},native_attempt_id=${scopeId},
              native_cursor=${cursor},native_receipt_id=${input.id},native_message_id=${input.id} where id=${ordinary}`;
          }
          await selectAccepted(
            deliveredOnly,
            deliveredRequest,
            deliveredScope,
            deliveredOnlyCursor,
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await setFenceStage('finished');
          const readContexts = () =>
            inspectNativeContextCompatibility(
              { generation: primary.generation, storageRoots: [runtimeRoot] },
              db,
            );
          const terminalContexts = await readContexts();
          const rootReceipts = (contexts: typeof terminalContexts) =>
            contexts.dEntrySessions.find(
              ({ nativeSessionId }) => nativeSessionId === root.nativeSessionId,
            )!.receipts;
          const terminalQueueFact = {
            kind: 'queue',
            taskId: ordinary,
            queueState: 'succeeded',
            recoveryPending: false,
            acceptanceCommitted: true,
            acceptanceConflict: false,
            fenceMatched: true,
          };
          expect(rootReceipts(terminalContexts)).toHaveLength(3);
          expect(rootReceipts(terminalContexts)).toContainEqual(
            expect.objectContaining(terminalQueueFact),
          );
          expect(
            (await inspect(nativeRootDigest(child))).dEntry.sessions,
          ).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                nativeSessionId: root.nativeSessionId,
                status: 'compatible',
                expectedMessages: rootReceipts(terminalContexts).length,
              }),
              expect.objectContaining({
                nativeSessionId: child.nativeSessionId,
                status: 'compatible',
                expectedMessages: 0,
              }),
            ]),
          );
          await db`update allrice_d_entry_task_queue set native_receipt_id=null where id=${ordinary}`;
          expect(rootReceipts(await readContexts())).toContainEqual(
            expect.objectContaining({
              ...terminalQueueFact,
              acceptanceCommitted: false,
            }),
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_task_queue set native_receipt_id=${deliveredOnly.id} where id=${ordinary}`;
          await db`update allrice_d_entry_task_queue set state='uncertain',
            claim_id=${attemptId},claim_instance_id=${instanceId},claim_epoch=1,claim_generation=${hostGeneration}
            where id=${ordinary}`;
          const uncertainContexts = await readContexts();
          expect(rootReceipts(uncertainContexts)).toContainEqual(
            expect.objectContaining({
              ...terminalQueueFact,
              queueState: 'uncertain',
            }),
          );
          expect(nativeRootDigest(uncertainContexts)).not.toBe(
            nativeRootDigest(terminalContexts),
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_task_queue set state='succeeded',
            claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null
            where id=${ordinary}`;
          const unfinishedHost = randomUUID();
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage)
            values (${f.user},${f.org},${ordinary},${unfinishedHost},${vmId},${root.nativeSessionId},'dispatching')`;
          const unfinishedContexts = await readContexts();
          expect(rootReceipts(unfinishedContexts)).toContainEqual(
            expect.objectContaining({
              ...terminalQueueFact,
              recoveryPending: true,
            }),
          );
          expect(nativeRootDigest(unfinishedContexts)).not.toBe(
            nativeRootDigest(terminalContexts),
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`delete from allrice_d_entry_account_execution_fences
            where execution_id=${ordinary} and generation=${unfinishedHost}`;

          const pendingCut = randomUUID();
          const laterRequest = randomUUID();
          await db`insert into allrice_d_entry_task_queue
            (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
             thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
             native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
             claim_id,claim_instance_id,claim_epoch,claim_generation,checkpoint)
            values (${pendingCut},304,304,${f.user},${f.org},${f.workspace},${employee.id},${thread.id},${vmId},
              ${root.nativeSessionId},'prompt',${laterRequest},${context.sessionId},'{}','uncertain',
              ${attemptId},'resume',${instanceId},1,${hostGeneration},${attemptId},${instanceId},1,${hostGeneration},
              ${db.json({ source: { operation: 'dispatch', attemptId: deliveredScope, messageId: deliveredOnly.id, cursor: deliveredOnlyCursor } })})`;
          expect(rootReceipts(await readContexts())).toContainEqual(
            expect.objectContaining({
              ...terminalQueueFact,
              recoveryPending: true,
            }),
          );
          const firstTurn = finishedTurn(deliveredOnly, 0, 1, 'First reply');
          const later = newInput(laterRequest, attemptId);
          const cursor = firstTurn.length;
          const offer = {
            type: 'agent/inbox/spliced',
            seq: SessionSeq(cursor),
            time: cursor,
            data: { target: 'next-turn', start: 0, inserted: [later] },
          } satisfies SessionEvent;
          const unopened = [
            ...firstTurn,
            offer,
            memberStop(cursor + 1, attemptId, later.id, null),
            {
              ...offer,
              seq: SessionSeq(cursor + 2),
              time: cursor + 2,
              data: {
                ...offer.data,
                inserted: [],
                removedCount: 1,
                outcome: 'canceled',
              },
            },
          ] satisfies SessionEvent[];
          try {
            await selectAccepted(
              deliveredOnly,
              deliveredRequest,
              deliveredScope,
              1,
            );
            await db.begin(async (tx) => {
              await tx`update allrice_d_entry_account_execution_fences set stage='finished',message_id=null,cursor=null
                where execution_id=${execution}`;
              await tx`update allrice_d_entry_task_queue set state='succeeded',native_operation='dispatch',
                claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null,checkpoint=null,
                native_message_id=${later.id},native_receipt_id=${later.id},native_cursor=${cursor}
                where id=${pendingCut}`;
              await tx`insert into allrice_d_entry_account_execution_fences
                (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
                values (${f.user},${f.org},${pendingCut},${hostGeneration},${vmId},${root.nativeSessionId},'finished',${later.id},${cursor})`;
            });
            const checkTurns = (
              events: SessionEvent[],
              check: () => Promise<void>,
            ) =>
              withJournals(
                [{ session: root, events }, { session: child }],
                check,
              );
            const rejectsMissing = () =>
              checkTurns(firstTurn, async () => {
                await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
                  `native_history_own_message ${vmId}/${root.nativeSessionId}`,
                );
              });
            const accepts = (events: SessionEvent[]) =>
              checkTurns(events, async () => {
                expect(
                  (await inspect(nativeRootDigest(child))).dEntry.verified,
                ).toBe(2);
              });
            await rejectsMissing();
            await accepts([
              ...firstTurn,
              offer,
              ...finishedTurn(later, cursor + 1, 2, 'Second reply'),
            ]);
            await db`update allrice_d_entry_task_queue set state='failed' where id=${pendingCut}`;
            await rejectsMissing();
            await db`update allrice_d_entry_task_queue set state='cancelled',source='delegation',
              input=${db.json({ nativeDispatchScopeId: attemptId, nativeTerminalTurn: null })}
              where id=${pendingCut}`;
            await rejectsMissing();
            expect(
              nativeInboxFacts(
                { events: unopened, inheritedEventCount: SessionLogOffset(0) },
                {
                  source: 'delegation',
                  messageId: later.id,
                  requestId: laterRequest,
                  settlement: { cursor, dispatchScopeId: attemptId },
                  terminalDetails: true,
                },
              ),
            ).toMatchObject({ terminal: 'cancelled', terminalTurn: null });
            await accepts(unopened);
          } finally {
            await db`delete from allrice_d_entry_account_execution_fences where execution_id=${pendingCut}`;
            await db`delete from allrice_d_entry_task_queue where id=${pendingCut}`;
            await db`update allrice_d_entry_account_execution_fences set stage='accepted',message_id=${message.id},cursor=0
              where execution_id=${execution}`;
            await selectAccepted(
              deliveredOnly,
              deliveredRequest,
              deliveredScope,
              deliveredOnlyCursor,
            );
          }

          async function measureInventoryReads(receiptCount: number) {
            const debug = db.options.debug;
            const statements: number[] = [];
            db.options.debug = (connection) => statements.push(connection);
            try {
              const sessions = await db.begin(
                'isolation level repeatable read read only',
                (tx) => inspectDEntryNativeSessions(tx, true, true),
              );
              expect(
                sessions.find(
                  ({ nativeSessionId }) =>
                    nativeSessionId === root.nativeSessionId,
                )?.receipts,
              ).toHaveLength(receiptCount);
              expect(new Set(statements).size).toBe(1);
              return statements.length;
            } finally {
              db.options.debug = debug;
            }
          }
          const smallInventoryReads = await measureInventoryReads(3);
          expect(smallInventoryReads).toBe(3);
          await db`with sample as (
            insert into allrice_d_entry_task_queue
              (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
              thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
              native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
              native_receipt_id,native_message_id,native_cursor)
            select gen_random_uuid(),400+n,400+n,${f.user}::uuid,${f.org}::uuid,${f.workspace}::uuid,${employee.id}::uuid,
              ${thread.id}::uuid,${vmId}::uuid,${root.nativeSessionId},'prompt','inventory-probe-' || n,
              ${context.sessionId}::uuid,'{}','succeeded',gen_random_uuid(),'dispatch',${instanceId}::uuid,
              1,${hostGeneration}::uuid,'inventory-probe-' || n,'inventory-probe-' || n,n
            from generate_series(1,24) series(n)
            returning person_id,organization_id,id,native_generation,vm_id,native_session_id,native_message_id,native_cursor
          )
          insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
          select person_id,organization_id,id,native_generation,vm_id,native_session_id,'finished',native_message_id,native_cursor
          from sample`;
          expect(await measureInventoryReads(51)).toBe(smallInventoryReads);
          await db`delete from allrice_d_entry_account_execution_fences
            where vm_id=${vmId} and native_session_id=${root.nativeSessionId} and message_id like 'inventory-probe-%'`;
          await db`delete from allrice_d_entry_task_queue
            where vm_id=${vmId} and native_session_id=${root.nativeSessionId} and request_id like 'inventory-probe-%'`;

          const memberEmployee = await createEmployeeInstance(context, {
            expectedOwnerId: f.user,
            workspaceId: f.workspace,
            requestId: randomUUID(),
            profile: { name: 'Retained Team member' },
          });
          const memberThread = await createChatSession(
            context,
            {
              workspaceId: f.workspace,
              employeeInstanceId: memberEmployee.id,
              title: 'Retained Team result',
            },
            { executionGeneration: '4.0' },
          );
          const member = {
            ...root,
            employeeInstanceId: memberEmployee.id,
            threadId: memberThread.id,
            nativeWorkspaceId: randomUUID(),
            nativeSessionId: randomUUID(),
            cwd: '/work/employees/' + memberEmployee.id,
            preset: {
              agentPreset: dEntryEmployeeAgentPresetId(
                memberEmployee.id,
                memberEmployee.revision,
                memberEmployee.source.employeeVersionId,
              ),
              employeeRevision: memberEmployee.revision,
              employeeVersionId: memberEmployee.source.employeeVersionId,
            },
          };
          const memberTask = randomUUID();
          const returnTask = randomUUID();
          try {
            await db.begin(async (tx) => {
              expect(
                await claimDEntryEmployeeSessionRoot(tx, member, {
                  ...member.preset,
                  instructions: 'Immutable Team member fixture',
                }),
              ).toBeTruthy();
              await pinDEntryEmployeeSession(tx, member, artifact);
            });
            const teamScope = randomUUID();
            const memberRpcId = randomUUID();
            const memberMessage = createUserMessage({
              content: [{ type: 'text', text: 'A retained Team request' }],
              source: {
                kind: 'user',
                rpcId: memberRpcId,
                principal: {
                  kind: 'allrice-d-entry',
                  scopeId: teamScope,
                  identity: {
                    ...messageIdentity,
                    threadId: member.threadId,
                    employeeInstanceId: member.employeeInstanceId,
                  },
                },
              } as Parameters<typeof createUserMessage>[0]['source'],
            });
            const memberInbox = {
              type: 'agent/inbox/spliced',
              seq: SessionSeq(0),
              time: 0,
              data: {
                target: 'next-turn',
                start: 0,
                inserted: [memberMessage],
              },
            } satisfies SessionEvent;
            const memberAnswer = 'Recovered Team result from the member turn';
            const memberTurn = finishedTurn(memberMessage, 1, 1, memberAnswer);
            const laterMemberInput = createUserMessage({
              content: [{ type: 'text', text: 'A later unrelated question' }],
              source: { kind: 'user', rpcId: randomUUID() },
            });
            await writeJournals([
              {
                session: member,
                events: [
                  memberInbox,
                  ...memberTurn,
                  ...finishedTurn(
                    laterMemberInput,
                    memberTurn.length + 1,
                    2,
                    'Unrelated later reply',
                  ),
                ],
              },
            ]);
            await writeWorkspace(false, root.nativeSessionId, member);
            storageDigest = await digestDEntryNativeStorage(
              readerRoot,
              workspacePath,
            );

            const teamAuthorization = {
              kind: 'built-in',
              grantEpoch: randomUUID(),
            };
            const leadOrigin = {
              runId: ordinary,
              nativeSessionId: root.nativeSessionId,
            };
            await db`update allrice_d_entry_task_queue set input=${db.json({
              builtInDelegation: {
                kind: 'built-in',
                taskId: ordinary,
                requestId: deliveredRequest,
                loginSessionId: context.sessionId!,
                binding: root,
              },
            })} where id=${ordinary}`;
            const memberRequest = 'c'.repeat(64);
            await db`insert into allrice_d_entry_task_queue
              (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
               thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
               native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
               native_receipt_id,native_message_id,native_cursor)
              values (${memberTask},305,305,${f.user},${f.org},${f.workspace},${member.employeeInstanceId},${member.threadId},${vmId},
                ${member.nativeSessionId},'delegation',${memberRequest},${context.sessionId},${db.json(
                  {
                    delegation: { ...leadOrigin, callId: 'delegate-member' },
                    teamReturnAuthorization: teamAuthorization,
                    nativeDispatchScopeId: teamScope,
                  },
                )},'succeeded',${teamScope},'dispatch',${instanceId},1,${hostGeneration},
                ${memberMessage.id},${memberMessage.id},0)`;
            await db`insert into allrice_d_entry_account_execution_fences
              (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
              values (${f.user},${f.org},${memberTask},${hostGeneration},${vmId},${member.nativeSessionId},'finished',${memberMessage.id},0)`;
            const host = {
              organizationId: f.org,
              personId: f.user,
              vmId,
              generation: hostGeneration,
              instanceId,
              leaseEpoch: 1,
            };
            type DelegationPorts = Parameters<
              typeof readAccountDelegationStatuses
            >[4];
            async function assertColdMemberResult(
              batch: boolean,
              acceptanceCommitted = true,
            ) {
              // Reopen persistence and start with the empty result cache of a new Host.
              const cache: NonNullable<DelegationPorts['cache']> = new Map();
              if (!acceptanceCommitted && !batch)
                cache.set(memberTask, {
                  messageId: memberMessage.id,
                  result: memberAnswer,
                });
              const readResult = vi.fn<DelegationPorts['readResult']>(
                async (receipt, signal) =>
                  nativeDelegationResult(
                    await readRetainedJournal(receipt.id, signal),
                    receipt.messageId,
                    receipt.requestId,
                    receipt.forTeamReturn === true,
                  ),
              );
              const status = await readAccountDelegationStatuses(
                host,
                context,
                memberTask,
                new AbortController().signal,
                {
                  cache,
                  readResult,
                  ...(batch && {
                    readResults: async ({ items }, signal) => ({
                      results: await Promise.all(
                        items.map(async (item) => ({
                          ok: true,
                          result: await readResult(item, signal),
                        })),
                      ),
                    }),
                  }),
                },
              );
              expect(status.statuses).toEqual([
                expect.objectContaining({
                  id: memberTask,
                  state: 'succeeded',
                  ...(acceptanceCommitted && { result: memberAnswer }),
                }),
              ]);
              if (!acceptanceCommitted)
                expect(status.statuses[0]).not.toHaveProperty('result');
              expect(readResult).toHaveBeenCalledExactlyOnceWith(
                {
                  id: member.nativeSessionId,
                  messageId: memberMessage.id,
                  requestId: memberRequest,
                  ...(!acceptanceCommitted && { forTeamReturn: true }),
                },
                expect.any(AbortSignal),
              );
              expect(cache.get(memberTask)).toEqual({
                messageId: memberMessage.id,
                result: acceptanceCommitted ? memberAnswer : null,
                ...(!acceptanceCommitted && { strictNativeRequest: true }),
              });
            }
            expect(
              nativeDelegationResult(
                await readRetainedJournal(member.nativeSessionId),
                memberMessage.id,
                memberRequest,
                true,
              ),
            ).toBeNull();
            expect(await readDEntryTeamReturns(db, host)).toEqual([
              expect.objectContaining({
                runId: ordinary,
                members: [expect.objectContaining({ id: memberTask })],
              }),
            ]);
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              `native_history_receipt ${vmId}/${member.nativeSessionId}`,
            );
            await db`update allrice_d_entry_task_queue set input=input || '{"teamReturnToLead":true}'
              where id=${memberTask}`;
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              `native_history_receipt ${vmId}/${member.nativeSessionId}`,
            );
            await db`update allrice_d_entry_task_queue set input=input - 'teamReturnToLead'
              where id=${memberTask}`;

            const returnRequest = dEntryTeamReturnRequestId(ordinary);
            const report =
              teamReturnInstruction +
              '\n' +
              JSON.stringify({
                originatingRunId: ordinary,
                reports: [
                  {
                    delegationId: memberTask,
                    status: 'succeeded',
                    task: null,
                    result: 'Stored Team result',
                    employee: 'Retained Team member',
                    threadId: member.threadId,
                  },
                ],
              });
            await db`insert into allrice_d_entry_task_queue
              (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
               thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
              values (${returnTask},306,306,${f.user},${f.org},${f.workspace},${root.employeeInstanceId},${root.threadId},${vmId},
                ${root.nativeSessionId},'delegation',${returnRequest},${context.sessionId},${db.json(
                  {
                    delegation: { ...leadOrigin, callId: returnRequest },
                    teamReturnToLead: true,
                    teamReturnAuthorization: teamAuthorization,
                    teamReturnMemberIds: [memberTask],
                    request: {
                      requestId: returnRequest,
                      sessionId: root.nativeSessionId,
                      mode: 'queue',
                      content: [{ type: 'text', text: report }],
                    },
                  },
                )})`;
            expect(await readDEntryTeamReturns(db, host)).toEqual([]);
            expect(
              (await inspect(nativeRootDigest(child))).dEntry.verified,
            ).toBe(3);
            await assertColdMemberResult(true);
            await db`delete from allrice_d_entry_task_queue where id=${returnTask}`;
            await db`update allrice_d_entry_task_queue set input=input || '{"teamReturnDismissed":true}'
              where id=${ordinary}`;
            expect(await readDEntryTeamReturns(db, host)).toEqual([]);
            expect(
              (await inspect(nativeRootDigest(child))).dEntry.verified,
            ).toBe(3);
            await assertColdMemberResult(false);
            await db`update allrice_d_entry_task_queue set native_receipt_id=null where id=${memberTask}`;
            await assertColdMemberResult(true, false);
            await db`update allrice_d_entry_task_queue set native_operation='resume' where id=${memberTask}`;
            await assertColdMemberResult(true);
            await db`update allrice_d_entry_account_execution_fences set message_id=${laterMemberInput.id} where execution_id=${memberTask}`;
            await assertColdMemberResult(false, false);
            await db`update allrice_d_entry_account_execution_fences set message_id=${memberMessage.id},cursor=1 where execution_id=${memberTask}`;
            await assertColdMemberResult(true, false);
            await assertColdMemberResult(false, false);
            await db`update allrice_d_entry_account_execution_fences set cursor=0 where execution_id=${memberTask}`;
            await db`update allrice_d_entry_task_queue set native_cursor=1 where id=${memberTask}`;
            await assertColdMemberResult(true, false);
            await db`update allrice_d_entry_task_queue set native_operation='dispatch',native_receipt_id=${memberMessage.id},native_cursor=0 where id=${memberTask}`;

            const legacyMember = randomUUID();
            await db`insert into allrice_d_entry_task_queue
              (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
               thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,native_message_id,native_cursor)
              select ${legacyMember},307,307,person_id,organization_id,workspace_id,employee_instance_id,
                thread_id,vm_id,native_session_id,source,${legacyMember},login_session_id,input,state,${laterMemberInput.id},0
              from allrice_d_entry_task_queue where id=${memberTask}`;
            try {
              const cache: NonNullable<DelegationPorts['cache']> = new Map();
              await expect(
                readAccountDelegationStatuses(
                  host,
                  context,
                  {
                    threadId: root.threadId,
                    statusIds: [memberTask, legacyMember],
                  },
                  new AbortController().signal,
                  {
                    cache,
                    readResult: vi.fn(),
                    async readResults({ items }) {
                      expect(
                        items.filter((item) => item.forTeamReturn),
                      ).toEqual([
                        expect.objectContaining({
                          messageId: laterMemberInput.id,
                        }),
                      ]);
                      return {
                        results: items.map((item) => ({
                          ok: true,
                          result: 'x'.repeat(item.forTeamReturn ? 3000 : 2049),
                        })),
                      };
                    },
                  },
                ),
              ).rejects.toThrow('D_ENTRY_DELEGATION_BATCH_MISMATCH');
              expect(cache.size).toBe(0);
            } finally {
              await db`delete from allrice_d_entry_task_queue where id=${legacyMember}`;
            }

            const { events: leadEvents } = await readRetainedJournal(
              root.nativeSessionId,
            );
            const leadJournals = [
              { session: root, events: leadEvents },
              { session: child },
            ];
            const memberRemoval = {
              ...memberInbox.data,
              inserted: [],
              removedCount: 1,
            };
            const begin = {
              type: 'turn/start',
              seq: SessionSeq(1),
              time: 1,
              data: { turn: 1 },
            } satisfies SessionEvent;
            const claimed = {
              ...memberInbox,
              seq: SessionSeq(2),
              time: 2,
              data: memberRemoval,
            };
            const cancelled = {
              ...claimed,
              data: { ...memberRemoval, outcome: 'canceled' },
            } satisfies SessionEvent;
            const preMessageTerminals = [
              {
                source: 'delegation',
                state: 'cancelled',
                nativeTerminalTurn: null,
                events: [
                  memberInbox,
                  memberStop(1, teamScope, memberMessage.id, null),
                  cancelled,
                ],
              },
              {
                source: 'delegation',
                state: 'cancelled',
                nativeTerminalTurn: 1,
                events: [
                  memberInbox,
                  begin,
                  claimed,
                  memberStop(3, teamScope, memberMessage.id, 1),
                  {
                    type: 'turn/end',
                    seq: SessionSeq(4),
                    time: 4,
                    data: {
                      turn: 1,
                      reason: { kind: 'aborted', reason: { kind: 'user' } },
                    },
                  },
                ],
              },
              {
                source: 'prompt',
                state: 'failed',
                nativeTerminalTurn: 1,
                events: [
                  memberInbox,
                  begin,
                  claimed,
                  { ...memberInbox, seq: SessionSeq(3), time: 3 },
                  { ...cancelled, seq: SessionSeq(4), time: 4 },
                  {
                    type: 'turn/end',
                    seq: SessionSeq(5),
                    time: 5,
                    data: {
                      turn: 1,
                      reason: {
                        kind: 'error',
                        error: {
                          code: 'MODEL_SWITCH_COMPACTION_FAILED',
                          message: 'Summary unavailable',
                        },
                      },
                    },
                  },
                ],
              },
            ] satisfies {
              source: 'delegation' | 'prompt';
              state: string;
              nativeTerminalTurn: number | null;
              events: SessionEvent[];
            }[];
            for (const {
              source,
              state,
              nativeTerminalTurn,
              events,
            } of preMessageTerminals) {
              expect(
                nativeInboxFacts(
                  { events, inheritedEventCount: SessionLogOffset(0) },
                  {
                    source,
                    requestId: memberRpcId,
                    messageId: memberMessage.id,
                    settlement: { cursor: 0, dispatchScopeId: teamScope },
                    terminalDetails: true,
                  },
                ),
              ).toMatchObject({
                cursor: 0,
                terminal: state,
                terminalTurn: nativeTerminalTurn,
              });
              await db`update allrice_d_entry_task_queue set source=${source},state=${state},
                request_id=${memberRpcId},
                input=(case when ${source}='prompt' then '{}'::jsonb else input end) || ${db.json({ nativeTerminalTurn })}
                where id=${memberTask}`;
              await withJournals(
                [...leadJournals, { session: member, events }],
                async () => {
                  expect(
                    (await inspect(nativeRootDigest(child))).dEntry.verified,
                  ).toBe(3);
                },
              );
            }

            await db.begin(async (tx) => {
              await tx`update allrice_d_entry_task_queue set state='succeeded',source='schedule',
                login_session_id=null,input='{}',native_receipt_id=${deliveredOnly.id},native_message_id=${deliveredOnly.id}
                where id=${memberTask}`;
              await tx`update allrice_d_entry_account_execution_fences set message_id=${deliveredOnly.id}
                where execution_id=${memberTask}`;
            });
            expect(rootReceipts(await readContexts())).toContainEqual(
              expect.objectContaining({
                ...terminalQueueFact,
                acceptanceConflict: true,
              }),
            );
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              'native_history_receipt_conflict',
            );

            const otherPerson = randomUUID();
            await db`insert into allrice_users (id,email,display_name,password_hash)
              values (${otherPerson},${otherPerson + '@example.test'},'Independent account fixture','not-login')`;
            await db`insert into allrice_d_entry_task_quotas (person_id) values (${otherPerson})`;
            await db`update allrice_d_entry_task_queue set person_id=${otherPerson} where id=${memberTask}`;
            expect(rootReceipts(await readContexts())).toContainEqual(
              expect.objectContaining(terminalQueueFact),
            );

            // A resumed task releases its accepted message column but still
            // owns a recovery cut in a different native session.
            const checkpoint = db.json({
              source: {
                operation: 'dispatch',
                attemptId: teamScope,
                messageId: memberMessage.id,
                cursor: 0,
              },
            });
            await selectAccepted(
              memberMessage,
              deliveredRequest,
              deliveredScope,
              0,
            );
            await db`update allrice_d_entry_task_queue set source='prompt',
              request_id=${memberRpcId},login_session_id=${context.sessionId},
              state='uncertain',native_operation='resume',native_attempt_id=${randomUUID()},
              native_receipt_id=null,native_message_id=null,native_cursor=null,
              claim_id=${teamScope},claim_instance_id=${instanceId},claim_epoch=1,claim_generation=${hostGeneration},
              checkpoint=${checkpoint} where id=${memberTask}`;
            const assertPeerRecovery = async (recoveryPending: boolean) =>
              expect(rootReceipts(await readContexts())).toContainEqual(
                expect.objectContaining({
                  ...terminalQueueFact,
                  recoveryPending,
                }),
              );
            await assertPeerRecovery(false);
            await db`update allrice_d_entry_task_queue set person_id=${f.user},
              organization_id=${randomUUID()} where id=${memberTask}`;
            await assertPeerRecovery(false);
            await db`update allrice_d_entry_task_queue set organization_id=${f.org} where id=${memberTask}`;
            await assertPeerRecovery(true);
            await db.begin(async (tx) => {
              await tx`update allrice_d_entry_account_execution_fences set stage='accepted',
                message_id=${memberMessage.id},cursor=0 where execution_id=${memberTask}`;
              await tx`update allrice_d_entry_task_queue set checkpoint=null where id=${memberTask}`;
            });
            await assertPeerRecovery(true);
            const peerGeneration = randomUUID();
            await db`update allrice_d_entry_account_execution_fences set execution_id=${ordinary},
              generation=${peerGeneration} where execution_id=${memberTask}`;
            await assertPeerRecovery(true);
            await db`update allrice_d_entry_account_execution_fences set execution_id=${memberTask},
              generation=${hostGeneration} where execution_id=${ordinary} and generation=${peerGeneration}`;
            await db`update allrice_d_entry_task_queue set checkpoint=${checkpoint} where id=${memberTask}`;
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              `native_history_receipt ${vmId}/${root.nativeSessionId}`,
            );
            await selectAccepted(
              deliveredOnly,
              deliveredRequest,
              deliveredScope,
              deliveredOnlyCursor,
            );

            // Only round one is mirrored in the queue's accepted message.
            function goalHistory(
              scope: typeof round.scope,
              prefix: readonly SessionEvent[] = [],
              sharedId?: typeof message.id,
            ) {
              const goalId = GoalId(randomUUID());
              const events = [...prefix];
              const previousTurn =
                prefix.findLast((event) => event.type === 'turn/start')?.data
                  .turn ?? 0;
              function appendRound(n: number, id?: typeof message.id) {
                const start = events.length;
                const turn = previousTurn + n;
                const input = createUserMessage({
                  source: { kind: 'goal', goalId, revision: 1, round: n },
                  content: [{ type: 'text', text: `Goal round ${n}` }],
                });
                const messageId = id ?? input.id;
                events.push(
                  {
                    type: 'turn/start',
                    seq: SessionSeq(start),
                    time: start,
                    data: { turn },
                  },
                  {
                    type: 'user/message',
                    seq: SessionSeq(start + 1),
                    time: start + 1,
                    data: { ...input, id: messageId },
                    surfaceOp: 'append',
                  },
                  {
                    type: 'turn/end',
                    seq: SessionSeq(start + 2),
                    time: start + 2,
                    data: { turn, reason: { kind: 'completed' } },
                  },
                );
                return {
                  ...round,
                  goalId,
                  scope,
                  round: n,
                  nativeTurn: turn,
                  nativeTurnStartSequence: start,
                  messageId,
                  cursor: start + 1,
                  receiptId: randomUUID(),
                  runId: randomUUID(),
                };
              }
              return {
                events,
                first: appendRound(1),
                second: appendRound(2, sharedId),
              };
            }
            const {
              first,
              second,
              events: goalEvents,
            } = goalHistory({
              ...round.scope,
              executionId: memberTask,
              attemptId: teamScope,
              nativeSessionId: member.nativeSessionId,
              employeeInstanceId: member.employeeInstanceId,
            });
            async function assertConflictingGoalSessions() {
              const error: unknown = await inspect(
                nativeRootDigest(child),
              ).catch((failure: unknown) => failure);
              if (!(error instanceof Error))
                throw Error('expected conflicting receipts');
              const [, details] = error.message.split('\n', 2);
              expect(JSON.parse(details ?? '')).toMatchObject({
                incompatible: 2,
                sessions: expect.arrayContaining(
                  [root, member].map(({ nativeSessionId }) =>
                    expect.objectContaining({
                      nativeSessionId,
                      status: 'native_history_receipt_conflict',
                    }),
                  ),
                ),
              });
            }
            await db.begin(async (tx) => {
              await tx`update allrice_d_entry_task_queue set source='goal',state='running',
                input=${goalEvidence([first, second])},native_operation='dispatch',native_attempt_id=${teamScope},
                native_message_id=${first.messageId},native_cursor=${first.cursor},
                native_receipt_id=${first.receiptId},checkpoint=null where id=${memberTask}`;
              await tx`update allrice_d_entry_account_execution_fences set message_id=${first.messageId},
                cursor=${first.cursor} where execution_id=${memberTask}`;
            });
            await withJournals(
              [...leadJournals, { session: member, events: goalEvents }],
              async () => {
                expect(
                  (await inspect(nativeRootDigest(child))).dEntry.verified,
                ).toBe(3);
                await selectAccepted(
                  { id: second.messageId },
                  deliveredRequest,
                  deliveredScope,
                  deliveredOnlyCursor,
                );
                const assertGoalConflict = async (recoveryPending: boolean) => {
                  expect(rootReceipts(await readContexts())).toContainEqual(
                    expect.objectContaining({
                      ...terminalQueueFact,
                      acceptanceConflict: true,
                      recoveryPending,
                    }),
                  );
                  await assertConflictingGoalSessions();
                };
                await assertGoalConflict(true);
                await db.begin(async (tx) => {
                  await tx`update allrice_d_entry_task_queue set state='succeeded',
                    claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null
                    where id=${memberTask}`;
                  await tx`update allrice_d_entry_account_execution_fences set stage='finished'
                    where execution_id=${memberTask}`;
                });
                await assertGoalConflict(false);
              },
            );
            const leadGoal = goalHistory(
              {
                ...round.scope,
                executionId: ordinary,
                attemptId: deliveredScope,
              },
              leadEvents,
              second.messageId,
            );
            await selectAccepted(
              { id: leadGoal.first.messageId },
              deliveredRequest,
              deliveredScope,
              leadGoal.first.cursor,
            );
            await db`update allrice_d_entry_task_queue set source='goal',
              input=${goalEvidence([leadGoal.first, leadGoal.second])},
              native_receipt_id=${leadGoal.first.receiptId} where id=${ordinary}`;
            await withJournals(
              [
                { session: root, events: leadGoal.events },
                { session: child },
                { session: member, events: goalEvents },
              ],
              async () => {
                const contexts = await readContexts();
                for (const { nativeSessionId } of [root, member]) {
                  expect(
                    contexts.dEntrySessions.find(
                      (item) => item.nativeSessionId === nativeSessionId,
                    )?.receipts,
                  ).toContainEqual(
                    expect.objectContaining({
                      kind: 'goal',
                      round: expect.objectContaining({
                        messageId: second.messageId,
                      }),
                      acceptanceConflict: true,
                    }),
                  );
                }
                await assertConflictingGoalSessions();
              },
            );
          } finally {
            await db`delete from allrice_d_entry_task_queue where id in (${memberTask},${returnTask})`;
            await db`delete from allrice_chat_sessions where id=${memberThread.id}`;
            await db`update allrice_d_entry_task_queue set source='prompt',input='{}' where id=${ordinary}`;
            await selectAccepted(
              deliveredOnly,
              deliveredRequest,
              deliveredScope,
              deliveredOnlyCursor,
            );
            await writeWorkspace(false);
            storageDigest = await digestDEntryNativeStorage(
              readerRoot,
              workspacePath,
            );
          }

          await db`update allrice_d_entry_account_execution_fences set stage='finished',message_id=null,cursor=null
            where execution_id=${execution}`;
          try {
            const previousMessage: SessionEvent = {
              type: 'user/message',
              seq: SessionSeq(0),
              time: 0,
              data: deliveredOnly,
              surfaceOp: 'append',
            };
            const inheritedEnd: SessionEvent = {
              type: 'session/end-seed',
              seq: SessionSeq(1),
              time: 1,
              data: { inherited: true },
            };
            const title: SessionEvent = {
              type: 'session/title',
              seq: SessionSeq(0),
              time: 0,
              data: {
                title: 'Restored title',
                source: { kind: 'user' },
                messageSeqs: [],
              },
            };
            const advisory: SessionEvent = {
              ...previousMessage,
              data: createUserMessage({
                content: [{ type: 'text', text: 'Runtime context' }],
                source: { kind: 'runtime-context' },
              }),
            };
            const unpairedAnswer = {
              type: 'allrice/input/answered',
              seq: SessionSeq(2),
              time: 2,
              data: {
                inputId: randomUUID(),
                questionId: 'q',
                turnId: root.nativeSessionId + ':turn:1',
              },
            } as unknown as SessionEvent;
            for (const { events, inherited, failure } of [
              {
                events: [],
                inherited: 0,
                failure: 'native_history_own_message',
              },
              {
                events: [previousMessage, inheritedEnd],
                inherited: 1,
                failure: 'native_history_own_message',
              },
              {
                events: [title],
                inherited: 0,
                failure: 'native_history_own_message',
              },
              {
                events: [advisory],
                inherited: 0,
                failure: 'native_history_own_message',
              },
              {
                events: [
                  {
                    type: 'turn/start',
                    seq: SessionSeq(0),
                    time: 0,
                    data: { turn: 1 },
                  } satisfies SessionEvent,
                  { ...previousMessage, seq: SessionSeq(1), time: 1 },
                  unpairedAnswer,
                ],
                inherited: 0,
                failure: 'native_session_projection',
              },
            ]) {
              await withJournals(
                [{ session: root, events, inherited }, { session: child }],
                async () => {
                  await expect(
                    inspect(nativeRootDigest(child)),
                  ).rejects.toThrow(failure);
                },
              );
            }
          } finally {
            await db`update allrice_d_entry_account_execution_fences set stage='accepted',message_id=${message.id},cursor=0
              where execution_id=${execution}`;
          }
          await setFenceStage('accepted');
          await selectAccepted(
            originalConflict,
            conflictRequest,
            conflictScope,
            conflictCursor,
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_principal',
          );
          await setFenceStage('finished');
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set native_operation='resume',native_receipt_id=null where id=${ordinary}`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set native_operation='dispatch',native_receipt_id=${originalConflict.id}
            where id=${ordinary}`;
          const predecessor = randomUUID();
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor,
             recovery,recovery_cursor,recovery_generation,superseded_by)
            values (${f.user},${f.org},${ordinary},${predecessor},${vmId},${root.nativeSessionId},'accepted',
              ${originalConflict.id},${conflictCursor},'resume-native',${conflictCursor},${hostGeneration},${hostGeneration})`;
          for (const generation of [predecessor, hostGeneration]) {
            await db`update allrice_d_entry_task_queue set native_generation=${generation} where id=${ordinary}`;
            expect(
              (await inspect(nativeRootDigest(child))).dEntry.verified,
            ).toBe(2);
          }
          const unrelatedGeneration = randomUUID();
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
            values (${f.user},${f.org},${ordinary},${unrelatedGeneration},${vmId},${root.nativeSessionId},'finished',
              ${originalConflict.id},${conflictCursor})`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_principal',
          );
          await db`delete from allrice_d_entry_account_execution_fences
            where execution_id=${ordinary} and generation=${unrelatedGeneration}`;
          const missingSuccessor = randomUUID();
          await db`update allrice_d_entry_account_execution_fences
            set recovery_generation=${missingSuccessor},superseded_by=${missingSuccessor}
            where execution_id=${ordinary} and generation=${predecessor}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_principal',
          );
          await db`delete from allrice_d_entry_account_execution_fences
            where execution_id=${ordinary} and generation=${predecessor}`;

          const retryPredecessor = randomUUID();
          const unofferedGeneration = randomUUID();
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,
              recovery,recovery_generation,superseded_by)
            values (${f.user},${f.org},${ordinary},${retryPredecessor},${vmId},${root.nativeSessionId},'dispatching',
                'needs-reconciliation',${unofferedGeneration},${unofferedGeneration}),
              (${f.user},${f.org},${ordinary},${unofferedGeneration},${vmId},${root.nativeSessionId},'finished',
                null,null,null)`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_principal',
          );
          await db`update allrice_d_entry_task_queue set input=${db.json({ [dispatchReplayedKey]: true })}
            where id=${ordinary}`;
          for (const generation of [unofferedGeneration, hostGeneration]) {
            await db`update allrice_d_entry_account_execution_fences
              set recovery_generation=${generation},superseded_by=${generation}
              where execution_id=${ordinary} and generation=${retryPredecessor}`;
            const receipts = rootReceipts(await readContexts());
            expect(receipts).toContainEqual(
              expect.objectContaining(terminalQueueFact),
            );
            expect(
              (await inspect(nativeRootDigest(child))).dEntry.verified,
            ).toBe(2);
          }
          await db`update allrice_d_entry_task_queue set native_generation=${retryPredecessor} where id=${ordinary}`;
          expect(rootReceipts(await readContexts())).toContainEqual(
            expect.objectContaining({
              ...terminalQueueFact,
              recoveryPending: true,
              fenceMatched: false,
            }),
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_principal',
          );
          await db.begin(async (tx) => {
            await tx`update allrice_d_entry_task_queue set native_generation=${hostGeneration},source='delegation',state='failed',
              input=${db.json({
                [dispatchReplayedKey]: true,
                nativeDispatchScopeId: conflictScope,
                teamReturnToLead: true,
                teamReturnAuthorization: {
                  kind: 'built-in',
                  grantEpoch: randomUUID(),
                },
              })} where id=${ordinary}`;
            await tx`update allrice_d_entry_account_execution_fences
              set recovery_generation=${unofferedGeneration},superseded_by=${unofferedGeneration}
              where execution_id=${ordinary} and generation=${retryPredecessor}`;
          });
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set source='prompt',state='succeeded',input='{}' where id=${ordinary}`;
          await db`delete from allrice_d_entry_account_execution_fences where execution_id=${ordinary}
            and generation in (${retryPredecessor},${unofferedGeneration})`;
          await setFenceStage('accepted');

          await selectAccepted(
            delegationInput,
            delegationRequest,
            delegationScope,
            delegationCursor,
          );
          await db`update allrice_d_entry_task_queue set source='delegation',
            input=${db.json({ nativeDispatchScopeId: delegationScope })} where id=${ordinary}`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          const adoptedHost = randomUUID();
          const terminalHost = randomUUID();
          await db`update allrice_d_entry_account_execution_fences
            set stage='effect-unknown',message_id=null,cursor=null,recovery='needs-reconciliation',
              recovery_generation=${adoptedHost},superseded_by=${adoptedHost}
            where execution_id=${ordinary} and generation=${hostGeneration}`;
          await db`insert into allrice_d_entry_account_execution_fences
            (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor,
              recovery,recovery_cursor,recovery_generation,superseded_by)
            values (${f.user},${f.org},${ordinary},${adoptedHost},${vmId},${root.nativeSessionId},'accepted',
              ${delegationInput.id},${delegationCursor},'resume-native',${delegationCursor + 1},${terminalHost},${terminalHost}),
              (${f.user},${f.org},${ordinary},${terminalHost},${vmId},${root.nativeSessionId},'finished',
              ${delegationInput.id},${delegationCursor + 2},null,null,null,null)`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          const wrongHost = randomUUID();
          await db`update allrice_d_entry_account_execution_fences set superseded_by=null
            where execution_id=${ordinary} and generation=${hostGeneration}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_account_execution_fences set superseded_by=${adoptedHost}
            where execution_id=${ordinary} and generation=${hostGeneration}`;
          await db`update allrice_d_entry_account_execution_fences set recovery_generation=${wrongHost},superseded_by=${wrongHost}
            where execution_id=${ordinary} and generation=${adoptedHost}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_account_execution_fences set recovery_generation=${terminalHost},superseded_by=${terminalHost}
            where execution_id=${ordinary} and generation=${adoptedHost}`;
          await db`update allrice_d_entry_account_execution_fences set message_id=${rightTarget.id}
            where execution_id=${ordinary} and generation=${terminalHost}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_account_execution_fences set message_id=${delegationInput.id},cursor=${delegationCursor}
            where execution_id=${ordinary} and generation=${terminalHost}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`delete from allrice_d_entry_account_execution_fences
            where execution_id=${ordinary} and generation in (${adoptedHost},${terminalHost})`;
          await db`update allrice_d_entry_account_execution_fences
            set stage='accepted',message_id=${delegationInput.id},cursor=${delegationCursor},
              recovery=null,recovery_generation=null,superseded_by=null
            where execution_id=${ordinary} and generation=${hostGeneration}`;
          await db`update allrice_d_entry_task_queue set native_attempt_id=${randomUUID()} where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_task_queue set source='prompt',input='{}' where id=${ordinary}`;
          await selectAccepted(message, promptRequest, promptScope, 0);
          const resumeAttempt = randomUUID();
          const checkpoint = {
            checkpointId: '1'.repeat(64),
            evidenceId: message.id,
            source: {
              operation: 'dispatch' as const,
              attemptId: promptScope,
              generation: hostGeneration,
              instanceId,
              leaseEpoch: 1,
              receiptId: message.id,
              messageId: message.id,
              cursor: 0,
            },
          };
          const legacyCheckpoint = {
            ...checkpoint,
            evidenceId: delegationInput.id,
            source: {
              ...checkpoint.source,
              attemptId: randomUUID(),
              receiptId: delegationInput.id,
              messageId: delegationInput.id,
              cursor: delegationCursor,
            },
          };
          await setFence(delegationInput.id, delegationCursor);
          await db`update allrice_d_entry_account_execution_fences set stage='dispatching'
            where execution_id=${ordinary}`;
          await db`update allrice_d_entry_task_queue set state='uncertain',source='delegation',
            request_id=${delegationRequest},native_attempt_id=${resumeAttempt},
            claim_id=${resumeAttempt},claim_instance_id=${instanceId},claim_epoch=1,claim_generation=${hostGeneration},
            native_operation='resume',native_receipt_id=null,native_message_id=null,native_cursor=null,
            checkpoint=${db.json(legacyCheckpoint)} where id=${ordinary}`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set checkpoint=${db.json({
            ...legacyCheckpoint,
            source: {
              ...legacyCheckpoint.source,
              cursor: delegationCursor + 1,
            },
          })} where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_resume_receipt',
          );
          const ambiguousAcceptance = ambiguousDelegations[0]!;
          await setFence(ambiguousAcceptance.id, ambiguousDelegationCursor);
          await db`update allrice_d_entry_task_queue set request_id=${ambiguousDelegationRequest},checkpoint=${db.json(
            {
              ...legacyCheckpoint,
              evidenceId: ambiguousAcceptance.id,
              source: {
                ...legacyCheckpoint.source,
                messageId: ambiguousAcceptance.id,
                receiptId: ambiguousAcceptance.id,
                cursor: ambiguousDelegationCursor,
              },
            },
          )} where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await setFence(message.id, 0);
          await db`update allrice_d_entry_account_execution_fences set stage='dispatching'
            where execution_id=${ordinary}`;
          await db`update allrice_d_entry_task_queue set state='uncertain',source='prompt',request_id=${promptRequest},native_attempt_id=${resumeAttempt},
            claim_id=${resumeAttempt},claim_instance_id=${instanceId},claim_epoch=1,claim_generation=${hostGeneration},
            native_operation='resume',native_receipt_id=null,native_message_id=null,native_cursor=null,
            checkpoint=${db.json(checkpoint)} where id=${ordinary}`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await db`update allrice_d_entry_task_queue set checkpoint=${db.json({
            ...checkpoint,
            source: { ...checkpoint.source, attemptId: resumeAttempt },
          })} where id=${ordinary}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_task_queue set state='succeeded',native_receipt_id=${message.id},
            claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null,
            native_message_id=${message.id},native_cursor=0,checkpoint=null where id=${ordinary}`;
          await db`update allrice_d_entry_account_execution_fences set stage='finished' where execution_id=${ordinary}`;
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await setFence(message.id, 1);
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await setFence(rightTarget.id, 4);
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_resume_receipt',
          );
          await db`update allrice_d_entry_task_queue set native_operation='dispatch' where id=${ordinary}`;
          await setFenceStage('accepted');
          for (const {
            requestId,
            scopeId,
            cursor,
            input,
          } of unmatchedPrincipals) {
            await selectAccepted(input, requestId, scopeId, cursor);
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              'native_history_principal',
            );
          }
          await db`delete from allrice_d_entry_account_execution_fences where execution_id=${ordinary}`;
          await db`delete from allrice_d_entry_task_queue where id=${ordinary}`;
          await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
          await writeWorkspace(true);
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_storage_capture_digest',
          );
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          expect(
            (await inspect(nativeRootDigest(child))).dEntry.sessions,
          ).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                archived: true,
                expectedMessages: 1,
                status: 'compatible',
              }),
            ]),
          );
          await writeWorkspace(true, randomUUID());
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_workspace_binding',
          );
          await writeWorkspace(true);
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          await db`update allrice_d_entry_account_execution_fences set message_id=${randomUUID()}
            where execution_id=${execution}`;
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'native_history_receipt',
          );
          await db`update allrice_d_entry_account_execution_fences set message_id=${message.id}
            where execution_id=${execution}`;
          const pending = await createChatSession(
            context,
            {
              workspaceId: f.workspace,
              employeeInstanceId: employee.id,
              title: 'Unconfirmed',
            },
            { executionGeneration: '4.0' },
          );
          try {
            await db.begin(async (tx) => {
              expect(
                await claimDEntryEmployeeSessionRoot(
                  tx,
                  { ...target, threadId: pending.id },
                  {
                    ...preset,
                    instructions: 'Immutable test instructions',
                  },
                ),
              ).toBeTruthy();
            });
            await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
              'unconfirmed_creation',
            );
          } finally {
            await db`delete from allrice_chat_sessions where id=${pending.id}`;
          }
          const before = await readNativeJournalContractHighWater(db);
          expect(() =>
            assertNativeJournalContractCovers(
              { current: 1, readsFrom: 1 },
              before.highWater,
            ),
          ).not.toThrow();
          // Real writer startup advances 0218 before the new release can append.
          await recordNativeJournalContract(NATIVE_JOURNAL_CONTRACT, db);
          const resumed = new Context();
          try {
            await resumed.plugin(persistence, { root: readerRoot }).await();
            const journal = resumed.get(
              'sessionPersistence',
            ) as SessionPersistence;
            await using writer = await journal.open(
              SessionId(root.nativeSessionId),
              'write',
            );
            await writer.append([
              {
                type: 'turn/start',
                seq: SessionSeq(afterSplices + retainedTurns.length),
                time: Date.now(),
                data: { turn: 4 },
              },
            ]);
            await writer.flush();
          } finally {
            await resumed.fiber.dispose();
          }
          await expect(
            recordNativeJournalContract({ current: 1, readsFrom: 1 }, db),
          ).rejects.toThrow('DSH_NATIVE_JOURNAL_CONTRACT_AHEAD');
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_storage_capture_digest',
          );
          storageDigest = await digestDEntryNativeStorage(
            readerRoot,
            workspacePath,
          );
          expect((await inspect(nativeRootDigest(child))).dEntry.verified).toBe(
            2,
          );
          await expect(
            inspect(nativeRootDigest(child), f.org, olderBirth, true),
          ).resolves.toMatchObject({
            dEntry: {
              verified: 2,
              sessions: expect.arrayContaining([
                expect.objectContaining({
                  birthGeneration: olderBirth,
                  checks: expect.objectContaining({
                    actualVmStorage: false,
                    nativeHistory: false,
                  }),
                }),
              ]),
            },
          });
          await expect(
            inspect(digest('unrelated origin'), f.org, olderBirth, true),
          ).rejects.toThrow('missing_birth_generation');
          await rm(readerRoot, { recursive: true });
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_storage_unreadable',
          );
          await writeFile(sourcePath, 'changed retained VM image');
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_source_image_identity',
          );
          await db.begin(async (tx) => {
            await tx`update person_virtual_machines set phase='deleted',disk_retained=false where vm_id=${vmId}`;
            await tx`insert into person_vm_audit (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
              values (${vmId},${f.user},${f.org},${randomUUID()},'delete-disk','succeeded',0)`;
          });
          await withCandidateBuild(db, async ({ check, seal }) => {
            await seal({ employeeMaxRunning: 5 });
            const { dEntry } = await check();
            expect(dEntry.sessions.map((entry) => entry.status)).toEqual([
              'purged_vm',
              'purged_vm',
            ]);
            await seal({ employeeMaxRunning: 6 });
            await expect(check()).rejects.toThrow(
              'vm_candidate_host_configuration',
            );
          });
          await verifyCandidateAccountStartup(db, ['purged_vm', 'purged_vm']);
        } finally {
          launch.mockRestore();
          await db`delete from allrice_d_entry_task_queue where thread_id=${thread.id} and vm_id=${vmId}`;
          await db`delete from allrice_chat_sessions where id=${thread.id}`;
        }
      },
      30_000,
    );

    it('verifies each control partition with the candidate and refuses a missing state root', async () => {
      stateRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'allrice-release-check-control-')),
      );
      const reference = {
        // Born under an earlier release of the generation: provenance only.
        artifactId: 'sha256:' + 'e'.repeat(64),
        profileId: 'allrice-once-control-v1',
        storageId: `release-check-${randomUUID()}`,
        stateRoot,
      };
      vi.stubEnv('ALLRICE_NATIVE_ONCE_REFERENCE', JSON.stringify(reference));
      await initializeNativeOncePartition(reference);
      expect((await check()).contexts.controlPartitions).toBe(1);
      expect(verifyControlHistory).toHaveBeenLastCalledWith(reference, []);
      const stopped = () =>
        checkNativeReleaseCandidate(primary, {
          sql: fixture.db,
          phase: 'stopped',
          verifyControlHistory,
        });
      expect((await stopped()).contexts.controlPartitions).toBe(1);
      const [writer] = await fixture.db`
        update allrice_native_once_partitions
        set epoch=1,owner_id='original-writer',token_digest=${digest('original-token')},
          expires_at=now(),closed=false,close_proof='null'::jsonb
        where partition_id='allrice-once-v1' returning owner_id,token_digest`;
      expect((await check()).contexts.controlPartitions).toBe(1);
      await expect(stopped()).rejects.toThrow(
        'DSH_NATIVE_CONTROL_WRITER_NOT_CLOSED [allrice-once-v1]',
      );
      const proofId = randomUUID();
      const proof = fixture.db.json({
        kind: 'verified_process_exit',
        partitionId: 'allrice-once-v1',
        epoch: 1,
        proofId,
        evidence: { pid: 123, exited: true },
        ownerId: writer!.owner_id,
        tokenDigest: writer!.token_digest,
      });
      await fixture.db`update allrice_native_once_partitions set closed=true,close_proof=${proof}
        where partition_id='allrice-once-v1'`;
      await expect(stopped()).rejects.toThrow(
        'DSH_NATIVE_CONTROL_WRITER_NOT_CLOSED [allrice-once-v1]',
      );
      await fixture.db`insert into allrice_native_once_close_proofs (partition_id,epoch,proof_id,proof)
        values ('allrice-once-v1',1,${proofId},${proof})`;
      expect((await stopped()).contexts.controlPartitions).toBe(1);
      await rm(stateRoot, { recursive: true, force: true });
      await expect(check()).rejects.toThrow(
        'DSH_NATIVE_CONTROL_HISTORY_UNREADABLE allrice-once-v1',
      );
    });
  },
);
