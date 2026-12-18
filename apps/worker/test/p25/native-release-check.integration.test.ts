/** MET-221 PR2b: deploy-dev's pre-stop check of a release candidate
 * (scripts/dev-release/verify-native-retention.mjs wraps this function).
 * Owned PostgreSQL schemas before and after 0218; no Dev services are used. */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as ContractExports from '@allrice/contracts';
import {
  DSH_INSTALLED_DISTRIBUTION,
  NATIVE_JOURNAL_CONTRACT,
  dEntryEmployeeAgentPresetId,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import { GoalId } from '@deepseek-ai/dsh-goal';
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import { descriptorOf } from '@deepseek-ai/dsh-storage-domain';
import { workspaceDomainSpec } from '@deepseek-ai/dsh-workspace';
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
import { createChatSession } from '../../../../packages/database/src/workspace/service.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
  readDEntryEmployeeSessionOrigin,
} from '../../../../packages/database/src/d-entry-employee-session.ts';
import { readDEntryNativeRetentionManifest } from '../../../../packages/database/src/d-entry-native-root.ts';
import { nativeRootDigest } from '../../../../packages/database/src/conversation/current-execution-binding.ts';
import * as NativeArtifact from '../../src/harness/dsh-native-artifact.js';
import {
  checkNativeReleaseCandidate,
  dEntrySourceImageIdentity,
  digestDEntryNativeStorage,
  extractDEntryJournalTree,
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
const digest = (text: string) =>
  'sha256:' + createHash('sha256').update(text).digest('hex');
const localTools = process.env.ALLRICE_MET309_EXT4_TOOLS;
const debugfs = localTools
  ? join(localTools, 'debugfs/debugfs')
  : '/usr/sbin/debugfs';
const mke2fs = localTools
  ? join(localTools, 'misc/mke2fs')
  : '/usr/sbin/mke2fs';

it.skipIf(!existsSync(debugfs) || !existsSync(mke2fs))(
  'matches the real ext4 journals to the preserved export and detects stale or substituted contents',
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'allrice-proof-ext4-')),
    );
    try {
      const home = '/.allrice-host-private/dsh';
      const input = join(root, 'payload');
      const sessions = join(input, home, 'sessions');
      const workspace = join(input, home, 'storages/workspace.json');
      const log = join(sessions, 'session', 'journal.jsonl');
      await mkdir(join(sessions, 'session'), { recursive: true });
      await mkdir(join(workspace, '..'), { recursive: true });
      await writeFile(workspace, '{"version":1}');
      await writeFile(log, '{"record":"approved"}\n');
      const expected = await digestDEntryNativeStorage(sessions, workspace);
      async function createAndRead(name: string) {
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
      await writeFile(log, '{"record":"substitute"}\n');
      expect(await createAndRead('substitute')).not.toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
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

suite.each(['0217_brand_content_feedback.sql', undefined] as const)(
  'release candidate pre-stop check (checkpoint %s)',
  (throughMigration) => {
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

    it.skipIf(throughMigration !== undefined)(
      'checks the live schema before the nullable birth column is applied',
      async () => {
        const migration = await readFile(
          new URL(
            '../../../../packages/database/migrations/0290_d_entry_session_birth_artifact.sql',
            import.meta.url,
          ),
          'utf8',
        );
        await fixture.db`alter table allrice_d_entry_employee_sessions drop column birth_artifact`;
        try {
          expect((await check()).dEntry.verified).toBe(0);
        } finally {
          await fixture.db.unsafe(migration);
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

    it.skipIf(throughMigration !== undefined)(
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
        ) => {
          const storage = new JsonStorageBackend(join(workspacePath, '..'));
          try {
            const unit = await storage.kv.open(
              descriptorOf(workspaceDomainSpec),
            );
            await unit.setGlobal({
              initialized: true,
              workspaceIds: [target.nativeWorkspaceId],
              archivedSessionIds: archived ? [root.nativeSessionId] : [],
            });
            const now = new Date().toISOString();
            await unit.putRecord('workspaces', target.nativeWorkspaceId, {
              path: root.cwd,
              title: 'Retained account chat',
              sessionIds: [nativeSessionId],
              createdAt: now,
              updatedAt: now,
            });
          } finally {
            await storage.close();
          }
        };
        await writeWorkspace(false);
        const message = createUserMessage({
          content: [
            {
              type: 'text',
              text: 'This was durably admitted under the older artifact.',
            },
          ],
          source: { kind: 'user', rpcId: randomUUID() as never },
        });
        const ctx = new Context();
        try {
          await ctx.plugin(persistence, { root: readerRoot }).await();
          const journal = ctx.get('sessionPersistence') as SessionPersistence;
          for (const item of [root, child]) {
            await using writer = await journal.create({
              id: SessionId(item.nativeSessionId),
              cwd: item.cwd,
              agentPreset: preset.agentPreset,
              createdAt: Date.now(),
              version: SESSION_FORMAT_VERSION,
              isSeeded: false,
              ...(item.parentNativeSessionId && {
                origin: 'subagent' as const,
                parentSession: SessionId(item.parentNativeSessionId),
              }),
            });
            if (item === root) {
              await writer.append([
                {
                  type: 'agent/inbox/spliced',
                  data: { target: 'next-turn', start: 0, inserted: [message] },
                  seq: SessionSeq(0),
                  time: Date.now(),
                },
              ]);
            }
            await writer.flush();
          }
        } finally {
          await ctx.fiber.dispose();
        }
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
            });
          };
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
                seq: SessionSeq(4),
                time: Date.now(),
                data: { turn: 2 },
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
          await rm(readerRoot, { recursive: true });
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_storage_unreadable',
          );
          await writeFile(sourcePath, 'changed retained VM image');
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_source_image_identity',
          );
        } finally {
          launch.mockRestore();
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
