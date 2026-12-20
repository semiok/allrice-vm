import { syntheticLegacyRuntimePackage } from '../platform-employees/legacy-runtime-package.fixture.ts';
import { personaRuntimePackageChecksum } from '../platform-employees/runtime-package-signature.ts';
import {
  buildEmployeeRuntimePackage,
  employeePersonaSourceSystemPrompt,
} from '../platform-employees/runtime-package.ts';
const oldGeneration = 'dsh-0.1.5-rc.3-a4c74a9' as const;
import {
  claimNextJob,
  startClaimedJob,
  prepareJobNativeSession,
  bindJobNativeSession,
} from '../execution/queue.ts';
import { acquireConversationRuntime } from './conversation-runtime.ts';
import { nativeBindingDescriptor } from '../native-session-binding.fixture.ts';
import {
  DSH_INSTALLED_DISTRIBUTION,
  EmployeeExecutionSnapshotSchema,
  type EmployeeRuntimePackage,
} from '@allrice/contracts';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from '../core/client.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import {
  createRunAuthorityFixture,
  type LegacyPublicationFixtureSource,
} from '../run-authority.fixture.ts';
import { createEmployeeAdministrationFixture } from '../employee-administration.fixture.ts';
import { queuePlatformEmployeeTestRun } from '../employees/platform-employees.ts';
import {
  assignEmployeeVersion,
  manageEmployeeAssignments,
} from '../employees/employeehub.ts';
import { ensureGeneralEmployeeInstance } from '../employees/employee-instances.ts';
import {
  createAssignedChatSession,
  sendChatMessage,
} from '../workspace/service.ts';
import { createSession, authenticateSession } from '../identity.ts';
import { nativeRootDigest } from './native-root-origin.ts';
import { PlatformEmployeeRuntimeProfileSchema } from '@allrice/contracts';
import { runtimePackageChecksum } from '../platform-employees/runtime-package.ts';
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'MET192 immutable first business INSERT origin: isolated real PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    const legacySeed = {
      artifactId: 'sha256:' + '0'.repeat(64),
      generation: 'dsh-0.1.5-rc.3-a4c74a9' as const,
      storageRoot: '/synthetic-legacy-seed',
    };
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_DSH_RETAINED_1_ARTIFACT_ID', legacySeed.artifactId);
      fixture = await createRuntimeFixtureDatabase();
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      vi.stubEnv(
        'ALLRICE_DSH_NEW_ROOT_ARTIFACT_ID',
        'sha256:' + 'a'.repeat(64),
      );
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '1');
      vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');
    }, 120000);
    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fixture?.close();
    }, 30000);
    async function authority(
      runtimePackage: EmployeeRuntimePackage,
      source?: LegacyPublicationFixtureSource,
    ) {
      const f = await createRunAuthorityFixture(fixture.db, {
        configure: false,
        runtimePackage,
        legacyPublication: source,
        allowedTools: runtimePackage.runtimeManifest.toolNames,
        runtimePolicy: {
          harness: 'dsh',
          provider: runtimePackage.runtimeManifest.provider,
          model: runtimePackage.runtimeManifest.model,
          reasoningEffort: 'xhigh',
          timeoutMs: 300000,
          fallbackModels: [],
          credentialReference: 'deployment:synthetic',
          baseUrl: null,
        },
      });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('fixture_login');
      return { ...f, context };
    }
    async function packaged() {
      const e = await createEmployeeAdministrationFixture(fixture.db);
      const queued = await queuePlatformEmployeeTestRun(e.employeeId, {
        environment: 'company',
        workspaceId: e.workspaceId,
        ownerId: e.ownerId,
        prompt: 'Synthetic only',
      });
      expect(queued.queued).toBe(true);
      const [row] =
        await fixture.db`select frozen_runtime_profile from allrice_platform_employee_test_runs where id=${queued.testRun!.id}`;
      const runtimePackage = PlatformEmployeeRuntimeProfileSchema.parse(
        row!.frozen_runtime_profile,
      ).runtimePackage!;
      return {
        employee: e,
        test: queued.testRun!,
        runtimePackage,
      };
    }
    it('concurrent first chat creation commits one origin with its published package, repeated creation never reissues', async () => {
      const { runtimePackage } = await packaged();
      const f = await authority(runtimePackage);
      await ensureGeneralEmployeeInstance(fixture.db, f.assignment);
      const id = randomUUID(),
        input = {
          workspaceId: f.workspace,
          employeeAssignmentId: f.assignment,
          title: 'Synthetic new origin',
        };
      const [a, b] = await Promise.all([
        createAssignedChatSession(f.context, input, { sessionId: id }),
        createAssignedChatSession(f.context, input, { sessionId: id }),
      ]);
      expect(a.id).toBe(b.id);
      const [first] =
        await fixture.db`select native_root_origin from allrice_chat_sessions where id=${id}`;
      expect(first!.native_root_origin).toMatchObject({
        contextId: id,
        rootSeed: id,
        schemaVersion: 2,
        birthSource: { packageChecksum: runtimePackage.checksum },
      });
      // Without a release primary a new birth is refused; an existing origin is
      // returned as stored and never reissued.
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', undefined);
      await createAssignedChatSession(f.context, input, { sessionId: id });
      const [again] =
        await fixture.db`select native_root_origin from allrice_chat_sessions where id=${id}`;
      expect(nativeRootDigest(again!.native_root_origin)).toBe(
        nativeRootDigest(first!.native_root_origin),
      );
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      // Repeated real PostgreSQL races exercise both redundant unique indexes;
      // this is not an application-level retry or a repeated model task.
      for (let n = 0; n < 8; n++) {
        const sameId = randomUUID();
        const pair = await Promise.all([
          createAssignedChatSession(f.context, input, { sessionId: sameId }),
          createAssignedChatSession(f.context, input, { sessionId: sameId }),
        ]);
        expect(pair.map((x) => x.id)).toEqual([sameId, sameId]);
        expect(
          await fixture.db`select id from allrice_chat_sessions where id=${sameId}`,
        ).toHaveLength(1);
      }
    });
    it('an old pre-upgrade Session is never retroactively issued a candidate origin', async () => {
      const { runtimePackage } = await packaged(),
        f = await authority(runtimePackage);
      const s = await createAssignedChatSession(
        f.context,
        {
          workspaceId: f.workspace,
          employeeAssignmentId: f.assignment,
          title: 'Idempotent old row',
        },
        { sessionId: f.session },
      );
      expect(s.id).toBe(f.session);
      const [r] =
        await fixture.db`select native_root_origin from allrice_chat_sessions where id=${f.session}`;
      expect(r!.native_root_origin).toBeNull();
    });
    it('preview first INSERT freezes actual test seed, generation/artifact and package, and mutation is rejected', async () => {
      const p = await packaged();
      const [r] =
        await fixture.db`select native_root_origin from allrice_platform_employee_test_runs where id=${p.test.id}`;
      expect(r!.native_root_origin).toMatchObject({
        contextKind: 'platform_employee_test',
        contextId: p.test.id,
        rootSeed: p.test.id,
        distributionGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'a'.repeat(64),
        schemaVersion: 2,
        birthSource: {
          purpose: 'platform_preview',
          packageChecksum: p.runtimePackage.checksum,
        },
      });
      await expect(
        fixture.db`update allrice_platform_employee_test_runs set native_root_origin=null where id=${p.test.id}`,
      ).rejects.toThrow('native root origin is immutable');
    });
    function resign(p: EmployeeRuntimePackage) {
      const m = p.runtimeManifest;
      p.capabilityFingerprint = runtimePackageChecksum({
        distributionGeneration: m.distributionGeneration,
        provider: m.provider,
        model: m.model,
        tools: [...m.toolNames].sort(),
        skills: p.skills.map((s) => ({
          name: s.name,
          checksum: s.checksum,
          requiredToolRefs: [...s.requiredToolRefs].sort(),
          ...(s.bundle ? { bundleChecksum: s.bundle.checksum } : {}),
        })),
        deniedCapabilities: [...m.deniedCapabilities].sort(),
      });
      if (p.schemaVersion === 3) {
        p.checksum = personaRuntimePackageChecksum(p);
        return;
      }
      p.checksum = runtimePackageChecksum({
        schemaVersion: p.schemaVersion,
        packageVersion: p.packageVersion,
        capabilityFingerprint: p.capabilityFingerprint,
        files: {
          identityMd: p.files.identityMd,
          soulMd: p.files.soulMd,
          userMd: p.files.userMd,
          agentsMd: p.files.agentsMd,
        },
        skills: p.skills,
        runtimeManifest: p.runtimeManifest,
      });
    }
    async function publishVersion(
      f: Awaited<ReturnType<typeof authority>>,
      runtimePackage: EmployeeRuntimePackage,
    ) {
      const id = randomUUID(),
        manifest = { ...f.manifest, runtimePackage };
      if (runtimePackage.schemaVersion === 3) {
        const { foundation } = runtimePackage;
        const { expressionStyle, outputLanguage, ...identity } =
          foundation.identity;
        Object.assign(manifest, {
          name: foundation.name,
          description: foundation.description,
          appearance: foundation.appearance,
          identity,
          partnerProfile: {
            ...manifest.partnerProfile,
            communicationStyle: expressionStyle,
            outputLanguage,
          },
          systemPrompt: employeePersonaSourceSystemPrompt(runtimePackage),
        });
      }
      await fixture.db`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
   select ${id},organization_id,workspace_id,employee_id,(select max(version)+1 from allrice_employee_versions where employee_id=${f.employee}),${manifest.name},model,${manifest.systemPrompt},capabilities,${runtimePackage.checksum},${fixture.db.json(manifest)},provider_snapshot from allrice_employee_versions where id=${f.version}`;
      return id;
    }
    async function send(f: Awaited<ReturnType<typeof authority>>, id: string) {
      return sendChatMessage(f.context, f.workspace, id, {
        text: 'Synthetic no-model acceptance',
        clientMessageId: randomUUID(),
        deliveryMode: 'follow_up',
      });
    }
    it('same-engine publication changes the next real Run package without changing birth provenance or a queued original Run', async () => {
      const { runtimePackage } = await packaged(),
        f = await authority(runtimePackage);
      const s = await createAssignedChatSession(f.context, {
        workspaceId: f.workspace,
        employeeAssignmentId: f.assignment,
        title: 'Same-engine publication',
      });
      const old = await send(f, s.id);
      const [before] =
        await fixture.db`select execution_snapshot,employee_version_id from allrice_employee_runs where run_id=${old.run!.id}`;
      const [birth] =
        await fixture.db`select native_root_origin from allrice_chat_sessions where id=${s.id}`;
      const claimed = await claimNextJob(f.worker.workerId, 60000);
      expect(claimed).not.toBeNull();
      expect(
        (
          await fixture.db`select run_id from allrice_jobs where id=${claimed!.id}`
        )[0]!.run_id,
      ).toBe(old.run!.id);
      const execution = await startClaimedJob(
        f.worker.workerId,
        claimed!.id,
        claimed!.lease!.token,
      );
      expect(execution).not.toBeNull();
      const conversation = await acquireConversationRuntime({
        organizationId: f.org,
        workspaceId: f.workspace,
        ownerId: f.user,
        sessionId: s.id,
        runId: old.run!.id,
        workerId: f.worker.workerId,
        configChecksum: before!.execution_snapshot.employee.definitionChecksum,
        compactThresholdTokens: 10000,
      });
      const nextPackage = structuredClone(runtimePackage);
      if (nextPackage.schemaVersion !== 3)
        throw Error('expected_persona_package');
      nextPackage.platformPolicy += '\nUpdated synthetic policy';
      resign(nextPackage);
      const next = await publishVersion(f, nextPackage);
      await fixture.db`update allrice_employee_assignments set employee_version_id=${next} where id=${f.assignment}`;
      const second = await send(f, s.id);
      const [run] =
        await fixture.db`select employee_version_id,execution_snapshot from allrice_employee_runs where run_id=${second.run!.id}`;
      expect(run!.employee_version_id).toBe(next);
      expect(
        run!.execution_snapshot.employee.definition.runtimePackage.checksum,
      ).toBe(nextPackage.checksum);
      expect(
        (
          await fixture.db`select native_root_origin from allrice_chat_sessions where id=${s.id}`
        )[0]!.native_root_origin,
      ).toEqual(birth!.native_root_origin);
      expect(birth!.native_root_origin.birthSource.employeeVersionId).toBe(
        f.version,
      );
      // Queued A is admitted after the mutable Session now points to B. Its
      // own CAS/Run snapshot stays A; only immutable birth A proves origin.
      const descriptor = nativeBindingDescriptor({
        organizationId: f.org,
        workspaceId: f.workspace,
        ownerId: f.user,
        contextKey: s.id,
        distributionGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
      });
      descriptor.artifactId = descriptor.artifactManifestDigest =
        'sha256:' + 'a'.repeat(64);
      const input = {
        workerId: f.worker.workerId,
        jobId: claimed!.id,
        leaseToken: claimed!.lease!.token,
        attempt: claimed!.attempt,
        subject: {
          kind: 'chat' as const,
          id: s.id,
          configChecksum: conversation.configChecksum,
          generation: conversation.generation,
          expectedThreadId: conversation.threadId,
        },
        descriptor,
      };
      const { descriptor: boundDescriptor, ...admission } = input;
      expect(
        (
          await prepareJobNativeSession({
            ...admission,
            nativeSessionId: boundDescriptor.nativeSessionId,
            storageContextKey: s.id,
          })
        ).origin,
      ).toEqual(birth!.native_root_origin);
      expect((await bindJobNativeSession(input)).binding).toMatchObject({
        bindingBasis: 'business_root_origin',
        artifactId: descriptor.artifactId,
      });

      expect(
        (
          await fixture.db`select execution_snapshot,employee_version_id from allrice_employee_runs where run_id=${old.run!.id}`
        )[0],
      ).toEqual(before);
    });
    it.each(['next-turn', 'explicit-assignment', 'bulk-assignment'] as const)(
      'legacy Session keeps its old package through %s, while a new Session adopts the candidate',
      async (mode) => {
        const { employee } = await packaged();
        const skills = await fixture.db<
          Parameters<typeof buildEmployeeRuntimePackage>[0]['skills']
        >`select * from allrice_platform_dsh_skills where id=${employee.skillId}`;
        const input = { definition: employee.definition, skills };
        // Draft r1 remains intact; both packages get distinct package revision
        // identities at first construction, before either is issued to a tenant.
        const oldPackage = syntheticLegacyRuntimePackage(
          buildEmployeeRuntimePackage({ ...input, revision: 2 }),
        );
        const runtimePackage = buildEmployeeRuntimePackage({
          ...input,
          revision: 3,
        });
        oldPackage.runtimeManifest.distributionGeneration = oldGeneration;
        resign(oldPackage);
        const f = await authority(oldPackage, {
            platformEmployeeId: employee.employeeId,
            definition: employee.definition,
            revision: 2,
            historicalGeneration: oldGeneration,
          }),
          // A real pre-upgrade first INSERT from the fixture, not a new v2 birth.
          s = { id: f.session };
        const [publication] =
          await fixture.db`select r.revision,r.runtime_profile
          from allrice_employee_version_sources p join allrice_platform_employee_revisions r on r.id=p.platform_revision_id
          where p.employee_version_id=${f.version} and p.organization_id=${f.org} and p.workspace_id=${f.workspace} and p.employee_id=${f.employee}`;
        expect(publication!.revision).toBe(2);
        expect(publication!.runtime_profile.distributionGeneration).toBe(
          oldGeneration,
        );
        expect(publication!.runtime_profile.runtimePackage).toEqual(oldPackage);
        expect(runtimePackage.packageVersion).toBe(
          `${employee.definition.key}:r3`,
        );
        const candidate = await publishVersion(f, runtimePackage);
        const [user] =
          await fixture.db`select email from allrice_users where id=${f.user}`;
        vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
        if (mode === 'explicit-assignment')
          await assignEmployeeVersion(f.context, f.assignment, {
            workspaceId: f.workspace,
            employeeVersionId: candidate,
          });
        else if (mode === 'bulk-assignment')
          await manageEmployeeAssignments(f.context, {
            workspaceId: f.workspace,
            employeeId: f.employee,
            userIds: [f.user],
          });
        else
          await fixture.db`update allrice_employee_assignments set employee_version_id=${candidate} where id=${f.assignment}`;
        const sent = await send(f, s.id);
        const [run] =
          await fixture.db`select employee_version_id,execution_snapshot from allrice_employee_runs where run_id=${sent.run!.id}`;
        expect(run!.employee_version_id).toBe(f.version);
        const snapshot = EmployeeExecutionSnapshotSchema.parse(
          run!.execution_snapshot,
        );
        if (snapshot.schemaVersion !== 2 || !snapshot.persona)
          throw Error('expected source-pinned historical engine');
        expect(snapshot.persona.source.engine).toMatchObject({
          employeeVersionId: f.version,
          templateRevision: 2,
          packageChecksum: oldPackage.checksum,
        });
        expect(snapshot.persona.source.basis).toMatchObject({
          kind: 'tenant_version',
          employeeVersionId: candidate,
          configChecksum: runtimePackage.checksum,
        });
        expect(snapshot.employee.definition).toEqual(f.manifest);
        const [session] =
          await fixture.db`select employee_version_id,native_root_origin from allrice_chat_sessions where id=${s.id}`;
        expect(session!.employee_version_id).toBe(f.version);
        expect(session!.native_root_origin).toBeNull();
        const fresh = await createAssignedChatSession(f.context, {
          workspaceId: f.workspace,
          employeeAssignmentId: f.assignment,
          title: 'Explicit new-engine Session',
        });
        const [newRow] =
          await fixture.db`select employee_version_id,native_root_origin from allrice_chat_sessions where id=${fresh.id}`;
        expect(newRow!.employee_version_id).toBe(candidate);
        expect(newRow!.native_root_origin.birthSource.employeeVersionId).toBe(
          candidate,
        );
      },
    );
    it('failed business creation rolls back its origin and absence never authorizes later replay', async () => {
      const { runtimePackage } = await packaged(),
        f = await authority(runtimePackage),
        id = randomUUID();
      await expect(
        fixture.db.begin(async (tx) => {
          await createAssignedChatSession(
            f.context,
            {
              workspaceId: f.workspace,
              employeeAssignmentId: f.assignment,
              title: 'Rollback',
            },
            { sessionId: id },
            tx,
          );
          throw Error('fixture rollback');
        }),
      ).rejects.toThrow('fixture rollback');
      expect(
        await fixture.db`select id from allrice_chat_sessions where id=${id}`,
      ).toHaveLength(0);
    });
  },
);
