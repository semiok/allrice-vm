import { randomUUID } from 'node:crypto';
import {
  employeeSkillAuthorRef,
  personalSkillLimits,
  vocationalManagedTools,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from '../identity.ts';
import * as vocationalSources from '../platform-content/vocational-skill-sources.ts';
import { runtimePolicyDigest } from '../runtime-policy-digest.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import {
  EmployeeSkillDraftError,
  loadOfficialAuthoredSkillNames,
  readEmployeeAuthoredSkillDraft,
  stageEmployeeAuthoredSkill,
} from './employee-authored-skill-drafts.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from './employee-config.ts';
import { readCurrentEmployeeBaseSkillSets } from './employee-current-skills.ts';
import { requirePersonalSkillBindingTargets } from './personal-skill-versions.ts';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'stageEmployeeAuthoredSkill advisory-lock I/O decoupling and (run_id, native_call_id) idempotency',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    }, 120_000);

    afterAll(async () => {
      try {
        await fixture?.close();
      } finally {
        vi.restoreAllMocks();
      }
    }, 30_000);

    async function seedScenario() {
      const { db } = fixture;
      const slug = randomUUID().slice(0, 8);
      const principal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: `draft-conc-${slug}`,
          organizationName: `Draft concurrency org ${slug}`,
          workspaceSlug: `ws-${slug}`,
          workspaceName: `Draft concurrency workspace ${slug}`,
          email: `draft-conc-${slug}@example.test`,
          displayName: `Draft concurrency user ${slug}`,
          role: 'member',
        },
        db,
      );
      const login = await createSession(principal.user.id);
      const context = await authenticateSession(login.token, {
        organizationId: principal.organizationId,
        workspaceId: principal.workspaceId,
      });
      if (!context || !context.sessionId) throw Error('Fixture login missing');

      const employeeId = randomUUID();
      const versionId = randomUUID();
      const assignmentId = randomUUID();
      const threadId = randomUUID();
      const runId = randomUUID();
      const vmId = randomUUID();
      const nativeSessionId = `native-draft-${slug}`;
      const manifest = employeeManifest({
        key: `author-${slug}`,
        name: `Author-${slug}`,
        description: 'Skill author fixture employee',
        role: 'Skill author',
      });
      await db`insert into allrice_employees
        (id,organization_id,workspace_id,employee_key,name)
        values (${employeeId},${principal.organizationId},${principal.workspaceId},${manifest.key},${manifest.name})`;
      await db`insert into allrice_employee_versions
        (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,
         description,manifest,provider_snapshot,skill_version_ids,config_checksum)
        values (${versionId},${principal.organizationId},${principal.workspaceId},${employeeId},1,
          ${manifest.name},${manifest.provider.model},${manifest.systemPrompt},
          ${db.json(manifest.capabilities)},${manifest.description},${db.json(manifest)},
          ${db.json(manifest.provider)},'[]',${employeeManifestChecksum(manifest)})`;
      await db`insert into allrice_employee_assignments
        (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,active,is_default)
        values (${assignmentId},${principal.organizationId},${principal.workspaceId},${employeeId},${versionId},${principal.user.id},true,true)`;
      await db`insert into allrice_employee_instances
        (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,profile)
        values (${assignmentId},${principal.organizationId},${principal.workspaceId},${principal.user.id},${assignmentId},'general',${versionId},${db.json({ name: `Author-${slug}` })})`;
      await db`insert into allrice_employee_instance_revisions
        (instance_id,revision,profile,operation)
        values (${assignmentId},1,${db.json({ name: `Author-${slug}` })},'create')`;
      await db`insert into allrice_chat_sessions
        (id,organization_id,workspace_id,owner_id,title,visibility,employee_assignment_id,employee_version_id,employee_instance_id,execution_generation)
        values (${threadId},${principal.organizationId},${principal.workspaceId},${principal.user.id},'Skill draft chat','private',${assignmentId},${versionId},${assignmentId},'4.0')`;
      await db`insert into allrice_runs
        (id,organization_id,workspace_id,owner_id,state,visibility)
        values (${runId},${principal.organizationId},${principal.workspaceId},${principal.user.id},'running','private')`;

      let seq = 1;
      const insertWitness = async (callId: string) => {
        const witnessId = randomUUID();
        await db`insert into allrice_run_events
          (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
          values (${witnessId},${principal.organizationId},${principal.workspaceId},${runId},${seq++},'harness.native',${db.json(
            {
              kind: 'witness',
              source: 'dsh-native-tool-operation-v1',
              tool: employeeSkillAuthorRef,
              nativeSessionId,
              callId,
            },
          )})`;
        return witnessId;
      };

      const session = {
        organizationId: principal.organizationId,
        workspaceId: principal.workspaceId,
        personId: principal.user.id,
        employeeInstanceId: assignmentId,
        threadId,
        vmId,
        nativeSessionId,
        nativeWorkspaceId: `ws-${slug}`,
        cwd: `/work/employees/${assignmentId}`,
        preset: {
          employeeRevision: 1,
          employeeVersionId: versionId,
          agentPreset: `allrice-employee-${assignmentId}-r1-${versionId}`,
        },
        parentNativeSessionId: null,
      };

      const buildInput = (name: string, archiveText = 'zip-bytes-v1') => {
        const archive = new TextEncoder().encode(archiveText);
        return {
          operation: 'create' as const,
          name,
          description: 'Draft test skill',
          card: {
            title: '核对记录',
            version: '1.0.0',
            examples: ['核对本周记录'],
          },
          definitionDigest: runtimePolicyDigest({ name, archiveText }),
          attachmentCount: 0,
          archive,
        };
      };

      return { db, context, session, runId, insertWitness, buildInput };
    }

    it('uses the current account login to read the original draft in its pinned thread and employee version', async () => {
      const { db, context, session, runId, insertWitness, buildInput } =
        await seedScenario();
      const callId = randomUUID();
      const witnessId = await insertWitness(callId);
      const login = await createSession(session.personId);
      const current = await authenticateSession(login.token, {
        organizationId: session.organizationId,
        workspaceId: session.workspaceId,
      });
      expect(current?.sessionId).toBe(login.id);
      const scope = {
        threadId: session.threadId,
        instanceId: session.employeeInstanceId,
        employeeVersionId: session.preset.employeeVersionId,
        employeeRevision: session.preset.employeeRevision,
      };
      const input = buildInput('cross-login-test');
      const draftId = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId, callId },
          input,
          new AbortController().signal,
          { officialSkillNames: new Set() },
        ),
      );
      await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${context.sessionId!}`;
      await expect(
        readEmployeeAuthoredSkillDraft(context, scope, draftId),
      ).rejects.toMatchObject({ code: 'not_found' });
      const read = await readEmployeeAuthoredSkillDraft(
        current!,
        scope,
        draftId,
        { archive: true },
      );
      expect(read.view).toMatchObject({
        id: draftId,
        callId,
        status: 'pending',
      });
      expect(read.bytes).toEqual(Buffer.from(input.archive));
      for (const wrong of [
        { threadId: randomUUID() },
        { instanceId: randomUUID() },
        { employeeVersionId: randomUUID() },
        { employeeRevision: scope.employeeRevision + 1 },
      ])
        await expect(
          readEmployeeAuthoredSkillDraft(
            current!,
            { ...scope, ...wrong },
            draftId,
          ),
        ).rejects.toMatchObject({ code: 'not_found' });
      expect(
        await db`select login_session_id,witness_id from allrice_employee_authored_skill_drafts
        where id=${draftId}`,
      ).toEqual([
        { login_session_id: context.sessionId, witness_id: witnessId },
      ]);
    });

    it('refuses a staged update preview if a different workspace loses access before delivery', async () => {
      const { db, context, session, runId, insertWitness, buildInput } =
        await seedScenario();
      const { organizationId, workspaceId, personId, employeeInstanceId } =
        session;
      const otherWorkspace = randomUUID();
      const otherEmployee = randomUUID();
      const otherVersion = randomUUID();
      const otherInstance = randomUUID();
      const installation = randomUUID();
      const skillVersion = randomUUID();
      const skill = buildInput('cross-workspace-author');
      const source = {
        kind: 'employee_authored',
        employeeInstanceId,
        employeeName: 'Author',
        draftId: randomUUID(),
        objectId: randomUUID(),
        fileName: 'SKILL.md',
        originalChecksum: skill.definitionDigest,
        byteLength: skill.archive.byteLength,
      };
      const definition = {
        name: skill.name,
        description: skill.description,
        card: skill.card,
        content: 'Fixture body',
        checksum: skill.definitionDigest,
        invocation: { modelInvocable: true, userInvocable: true },
      };
      await db.begin(async (tx) => {
        await tx`update allrice_memberships set workspace_id=${workspaceId}
          where organization_id=${organizationId} and user_id=${personId} and workspace_id is null`;
        await tx`insert into allrice_workspaces(id,organization_id,slug,name)
          values(${otherWorkspace},${organizationId},'other','Private other workspace')`;
        await tx`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
          values(${organizationId},${otherWorkspace},${personId},'member')`;
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          values(${otherEmployee},${organizationId},${otherWorkspace},'other','Cross workspace employee')`;
        await tx`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,
          description,manifest,provider_snapshot,skill_version_ids,config_checksum)
          select ${otherVersion},organization_id,${otherWorkspace},${otherEmployee},1,name,model,system_prompt,capabilities,
            description,manifest,provider_snapshot,skill_version_ids,config_checksum
          from allrice_employee_versions where id=${session.preset.employeeVersionId}`;
        await tx`insert into allrice_employee_assignments(id,organization_id,workspace_id,employee_id,employee_version_id,user_id,active)
          values(${otherInstance},${organizationId},${otherWorkspace},${otherEmployee},${otherVersion},${personId},true)`;
        await tx`insert into allrice_employee_instances(id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,profile)
          values(${otherInstance},${organizationId},${otherWorkspace},${personId},${otherInstance},'general',${otherVersion},${tx.json({ name: 'Cross workspace employee' })})`;
        await tx`insert into allrice_personal_skill_installations(id,organization_id,owner_id,name,state,current_version_id)
          values(${installation},${organizationId},${personId},${skill.name},'installed',${skillVersion})`;
        await tx`insert into allrice_personal_skill_versions(id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum)
          values(${skillVersion},${organizationId},${personId},${installation},1,${tx.json(source)},'Fixture body',${tx.json(definition)},${runtimePolicyDigest(definition)})`;
        await tx`insert into allrice_personal_skill_bindings(organization_id,workspace_id,owner_id,instance_id,installation_id,enabled)
          values(${organizationId},${otherWorkspace},${personId},${otherInstance},${installation},true)`;
      });
      const callId = randomUUID();
      const witnessId = await insertWitness(callId);
      const draft = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId, callId },
          {
            ...skill,
            operation: 'update',
            installationId: installation,
            changeSummary: '核对更多字段',
            card: { ...skill.card, version: '1.1.0' },
          },
          new AbortController().signal,
          { officialSkillNames: new Set() },
        ),
      );
      const nextLogin = await createSession(personId);
      const current = (await authenticateSession(nextLogin.token, {
        organizationId,
        workspaceId,
      }))!;
      const preview = await readEmployeeAuthoredSkillDraft(
        current,
        {
          instanceId: employeeInstanceId,
          threadId: session.threadId,
          employeeVersionId: session.preset.employeeVersionId,
          employeeRevision: session.preset.employeeRevision,
        },
        draft,
      );
      expect(preview.view.otherWorkspaceBindings).toEqual([
        expect.objectContaining({
          workspaceLabel: 'Private other workspace',
          employeeLabel: 'Cross workspace employee',
        }),
      ]);
      if (!preview.recheckImpact)
        throw Error('Missing update preview egress check');
      await expect(preview.recheckImpact()).resolves.toBeUndefined();
      await db`delete from allrice_memberships where organization_id=${organizationId} and user_id=${personId} and workspace_id=${otherWorkspace}`;
      await expect(preview.recheckImpact()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
    });

    it('checks up to fifty confirmation targets on one connection with a fixed query count', async () => {
      const { db, context, session } = await seedScenario();
      const {
        organizationId,
        workspaceId,
        personId,
        employeeInstanceId,
        preset,
      } = session;
      const extra = await db<
        { id: string }[]
      >`insert into allrice_employee_instances
        (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,profile,creation_request_id,creation_input)
        select gen_random_uuid(),${organizationId}::uuid,${workspaceId}::uuid,${personId}::uuid,${employeeInstanceId}::uuid,'custom',${preset.employeeVersionId}::uuid,'{}'::jsonb,gen_random_uuid(),'{}'::jsonb
        from generate_series(1,49) returning id`;
      const targets = [employeeInstanceId, ...extra.map(({ id }) => id)].map(
        (instanceId) => ({ instanceId, workspaceId }),
      );
      const original = db.options.debug;
      const sampled: {
        size: number;
        queries: number;
        connections: number;
        elapsedMs: number;
      }[] = [];
      try {
        for (const size of [0, 1, 8, 50]) {
          let queries = 0;
          const connections = new Set<number>();
          db.options.debug = (connection) => {
            queries++;
            connections.add(connection);
          };
          const started = performance.now();
          await db.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-content:${organizationId}`},0))`;
            const selected = targets.slice(0, size);
            if (selected[0])
              selected.push({
                instanceId: selected[0].instanceId.toUpperCase(),
                workspaceId: workspaceId.toUpperCase(),
              });
            const scope = await requirePersonalSkillBindingTargets(
              tx,
              context,
              selected,
              true,
            );
            expect(scope).toHaveLength(size);
            expect(
              await readCurrentEmployeeBaseSkillSets(tx, scope),
            ).toHaveLength(size);
          });
          sampled.push({
            size,
            queries,
            connections: connections.size,
            elapsedMs: Math.round(performance.now() - started),
          });
        }
      } finally {
        db.options.debug = original;
      }
      expect(sampled.every(({ connections }) => connections === 1)).toBe(true);
      expect(sampled[1]!.queries).toBeGreaterThan(sampled[0]!.queries);
      expect(
        sampled.filter(({ size }) => size > 0).map(({ queries }) => queries),
      ).toEqual(Array(3).fill(sampled[1]!.queries));
      console.info('AUTHORED_SKILL_TARGET_SQL', JSON.stringify(sampled));
    });

    it('never performs disk readOfficialSkillSources while holding the authored-skill-drafts advisory lock', async () => {
      const scenario = await seedScenario();
      const { db, context, session, runId, insertWitness, buildInput } =
        scenario;
      const lockKey = `authored-skill-drafts:${session.organizationId}:${session.personId}`;
      let lockHeldDuringRead = false;
      const originalRead = vocationalSources.readOfficialSkillSources;
      const readSpy = vi
        .spyOn(vocationalSources, 'readOfficialSkillSources')
        .mockImplementation(async (...args) => {
          // Probe from a separate pool connection whether the advisory lock is currently held.
          const [probe] = await db<{ locked: boolean }[]>`
            select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as locked`;
          if (probe?.locked) {
            await db`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`;
          } else {
            lockHeldDuringRead = true;
          }
          return originalRead(...args);
        });

      const callId1 = `call-${randomUUID()}`;
      const witness1 = await insertWitness(callId1);
      const id1 = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness1, callId: callId1 },
          buildInput(`custom-skill-${randomUUID().slice(0, 6)}`),
          new AbortController().signal,
        ),
      );
      expect(id1).toBeTruthy();
      expect(lockHeldDuringRead).toBe(false);

      // Subsequent staging calls hit the in-memory immutable catalog set: 0 disk reads inside tx.
      const callsAfterFirst = readSpy.mock.calls.length;
      const callId2 = `call-${randomUUID()}`;
      const witness2 = await insertWitness(callId2);
      const id2 = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness2, callId: callId2 },
          buildInput(`custom-skill-${randomUUID().slice(0, 6)}`),
          new AbortController().signal,
        ),
      );
      expect(id2).toBeTruthy();
      expect(readSpy.mock.calls.length).toBe(callsAfterFirst);

      // Explicit preloading outside tx also guarantees zero disk reads inside tx.
      const preloaded = await loadOfficialAuthoredSkillNames();
      expect(preloaded.size).toBeGreaterThan(0);
      const officialName = (
        await originalRead(undefined, vocationalManagedTools)
      ).skills[0]!.name;
      const callId3 = `call-${randomUUID()}`;
      const witness3 = await insertWitness(callId3);
      await expect(
        db.begin((tx) =>
          stageEmployeeAuthoredSkill(
            tx,
            context,
            session,
            { runId, witnessId: witness3, callId: callId3 },
            buildInput(officialName),
            new AbortController().signal,
            { officialSkillNames: preloaded },
          ),
        ),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof EmployeeSkillDraftError &&
          error.code === 'name_conflict',
      );
      readSpy.mockRestore();
    });

    it('handles (run_id, native_call_id) retries idempotently (even at quota limit) and rejects tampered or unauthorized replays', async () => {
      const scenario = await seedScenario();
      const { db, context, session, runId, insertWitness, buildInput } =
        scenario;
      const preloaded = await loadOfficialAuthoredSkillNames();
      const signal = new AbortController().signal;
      const callId = `idempotent-call-${randomUUID()}`;
      const witness1 = await insertWitness(callId);
      const skillName = `idem-skill-${randomUUID().slice(0, 6)}`;
      const input = buildInput(skillName, 'archive-v1');

      const firstId = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness1, callId },
          input,
          signal,
          { officialSkillNames: preloaded },
        ),
      );

      // Exact replay with same witness returns the same draft ID with zero 23505.
      const replaySameWitness = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness1, callId },
          input,
          signal,
          { officialSkillNames: preloaded },
        ),
      );
      expect(replaySameWitness).toBe(firstId);

      // Replay with a second valid witness for the same (run_id, native_call_id) also returns firstId.
      const witness2 = await insertWitness(callId);
      const replayNewWitness = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness2, callId },
          input,
          signal,
          { officialSkillNames: preloaded },
        ),
      );
      expect(replayNewWitness).toBe(firstId);

      // Replay with explicit undefined optional card property normalizes identically to JSONB.
      const replayWithUndefinedOptional = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness2, callId },
          {
            ...input,
            card: { ...input.card, category: undefined },
          },
          signal,
          { officialSkillNames: preloaded },
        ),
      );
      expect(replayWithUndefinedOptional).toBe(firstId);

      // Tampered payload under the same (run_id, native_call_id) must fail closed.
      await expect(
        db.begin((tx) =>
          stageEmployeeAuthoredSkill(
            tx,
            context,
            session,
            { runId, witnessId: witness2, callId },
            buildInput(skillName, 'archive-tampered'),
            signal,
            { officialSkillNames: preloaded },
          ),
        ),
      ).rejects.toBeInstanceOf(DataAccessError);

      // Unauthorized / non-existent witness for an existing (run_id, native_call_id) must fail closed.
      await expect(
        db.begin((tx) =>
          stageEmployeeAuthoredSkill(
            tx,
            context,
            session,
            { runId, witnessId: randomUUID(), callId },
            input,
            signal,
            { officialSkillNames: preloaded },
          ),
        ),
      ).rejects.toBeInstanceOf(DataAccessError);

      // Fill up to personalSkillLimits.installations and verify idempotent retry still succeeds.
      const remaining = personalSkillLimits.installations - 1;
      for (let i = 0; i < remaining; i++) {
        const extraCallId = `fill-${i}-${randomUUID()}`;
        const extraWitness = await insertWitness(extraCallId);
        await db.begin((tx) =>
          stageEmployeeAuthoredSkill(
            tx,
            context,
            session,
            { runId, witnessId: extraWitness, callId: extraCallId },
            buildInput(`fill-skill-${i}-${randomUUID().slice(0, 6)}`),
            signal,
            { officialSkillNames: preloaded },
          ),
        );
      }

      // A brand-new callId must hit the quota limit...
      const overLimitCallId = `over-limit-${randomUUID()}`;
      const overLimitWitness = await insertWitness(overLimitCallId);
      await expect(
        db.begin((tx) =>
          stageEmployeeAuthoredSkill(
            tx,
            context,
            session,
            { runId, witnessId: overLimitWitness, callId: overLimitCallId },
            buildInput(`over-limit-${randomUUID().slice(0, 6)}`),
            signal,
            { officialSkillNames: preloaded },
          ),
        ),
      ).rejects.toMatchObject({ code: 'limit' });

      // ...while retrying the already-staged (run_id, native_call_id) succeeds idempotently!
      const replayAtLimit = await db.begin((tx) =>
        stageEmployeeAuthoredSkill(
          tx,
          context,
          session,
          { runId, witnessId: witness1, callId },
          input,
          signal,
          { officialSkillNames: preloaded },
        ),
      );
      expect(replayAtLimit).toBe(firstId);

      const [rowCount] = await db<{ total: number }[]>`
        select count(*)::int as total
        from allrice_employee_authored_skill_drafts
        where run_id = ${runId} and native_call_id = ${callId}`;
      expect(rowCount?.total).toBe(1);
    });
  },
);
