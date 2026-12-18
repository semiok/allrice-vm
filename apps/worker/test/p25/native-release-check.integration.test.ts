/** MET-221 PR2b: deploy-dev's pre-stop check of a release candidate
 * (scripts/dev-release/verify-native-retention.mjs wraps this function).
 * Owned PostgreSQL schemas before and after 0218; no Dev services are used. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as ContractExports from '@allrice/contracts';
import {
  DSH_INSTALLED_DISTRIBUTION,
  dEntryEmployeeAgentPresetId,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  runtimeTaskFixture,
  createRuntimeFixtureDatabase,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { initializeNativeOncePartition } from '../../../../packages/database/src/native-schedule-once-product.ts';
import { NATIVE_JOURNAL_CONTRACT_KEY } from '../../../../packages/database/src/native-journal-contract-store.ts';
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
import { checkNativeReleaseCandidate } from '../../src/harness/dsh-native-release-check.js';

const olderBirth = vi.hoisted(() => 'dsh-0.2.0-2222222');
vi.mock('@allrice/contracts', async (importOriginal) => {
  const original = await importOriginal<typeof ContractExports>();
  return {
    ...original,
    DSH_INSTALLED_DISTRIBUTION: {
      ...original.DSH_INSTALLED_DISTRIBUTION,
      nativeSessionCompatibility: [
        {
          birthGeneration: olderBirth,
          runtimeGeneration: original.DSH_INSTALLED_DISTRIBUTION.generation,
          profileId: 'account',
          journalContract: 1,
          replayEvidence: 'sha256:' + 'e'.repeat(64),
        },
      ],
    },
  };
});
const digest = (text: string) =>
  'sha256:' + createHash('sha256').update(text).digest('hex');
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
          current: 1,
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

    it('refuses a database whose journals are newer, or whose row is malformed', async () => {
      const rollback = Error('rollback contract probe');
      await expect(
        fixture.db.begin(async (tx) => {
          const set = (value: Record<string, unknown>) => tx`
        insert into allrice_runtime_metadata (key,value,updated_at)
        values (${NATIVE_JOURNAL_CONTRACT_KEY},${tx.json(value as never)},now())
        on conflict (key) do update set value=excluded.value`;
          await set({ highWater: 2 });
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
        await expect(db`update allrice_d_entry_employee_sessions set birth_artifact=${db.json(artifact)}
          where vm_id=${vmId} and native_session_id=${child.nativeSessionId}`).rejects.toThrow(
          'D entry employee origin is immutable',
        );

        const vmRoot = join(runtimeRoot, vmId);
        const ref = JSON.stringify({
          vmId,
          organizationId: f.org,
          personId: f.user,
          launch: { workDisk: { inode: '123' } },
        });
        await mkdir(join(vmRoot, 'microsandbox'), { recursive: true });
        await writeFile(
          join(vmRoot, 'microsandbox/allrice-readonly-dsh.json'),
          ref,
        );
        const artifactSha256 = artifact.artifactId.slice(7);
        const descriptor = JSON.stringify({
          kind: 'allrice-dsh-readonly-directory-v2',
          dshVersion: '0.2.0',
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
                parentSession: SessionId(item.parentNativeSessionId),
              }),
            });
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
            args: [
              join(
                import.meta.dirname,
                '../../dsh/allrice-jsonrpc-runtime.mjs',
              ),
            ],
            profile: '',
          });
        try {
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
          await rm(readerRoot, { recursive: true });
          await expect(inspect(nativeRootDigest(child))).rejects.toThrow(
            'vm_storage_unreadable',
          );
        } finally {
          launch.mockRestore();
          await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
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
      await rm(stateRoot, { recursive: true, force: true });
      await expect(check()).rejects.toThrow(
        'DSH_NATIVE_CONTROL_HISTORY_UNREADABLE allrice-once-v1',
      );
    });
  },
);
