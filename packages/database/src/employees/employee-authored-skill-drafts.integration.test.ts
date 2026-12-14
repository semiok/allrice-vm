import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  employeeSkillAuthorRef,
  personalSkillLimits,
  vocationalManagedTools,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { requireEmployeePanelsAccess } from '../employee-panels-access.ts';
import { skillBytesChecksum } from '../skill-bundles.ts';
import { parsePersonalSkill } from '@allrice/skill-import';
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
  assertEmployeeAuthoredSkillReceiptCurrent,
  loadOfficialAuthoredSkillNames,
  readEmployeeAuthoredSkillDraft,
  stageEmployeeAuthoredSkill,
} from './employee-authored-skill-drafts.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from './employee-config.ts';
import {
  confirmPersonalSkillBrowser,
  preparePersonalSkillBrowserConfirmation,
  replayEmployeeAuthoredSkillConfirmation,
  type PersonalSkillWriteAuthority,
} from './personal-skill-browser.ts';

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

    it('bounds SQL and physical connections across full confirmation, exact replay and update preview', async () => {
      const { db, context, session, runId, insertWitness, buildInput } =
        await seedScenario();
      const {
        organizationId,
        workspaceId,
        personId,
        employeeInstanceId,
        preset,
        threadId,
      } = session;
      const extra = await db<
        { id: string }[]
      >`insert into allrice_employee_instances
        (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,profile,creation_request_id,creation_input)
        select gen_random_uuid(),${organizationId}::uuid,${workspaceId}::uuid,${personId}::uuid,${employeeInstanceId}::uuid,'custom',${preset.employeeVersionId}::uuid,'{}'::jsonb,gen_random_uuid(),'{}'::jsonb
        from generate_series(1,49) returning id`;
      const targets = [employeeInstanceId, ...extra.map(({ id }) => id)];
      const scope = {
        instanceId: employeeInstanceId,
        threadId,
        employeeVersionId: preset.employeeVersionId,
        employeeRevision: preset.employeeRevision,
      };
      const authorize: PersonalSkillWriteAuthority = async (
        candidate,
        id,
        tx,
      ) => {
        expect(
          await requireEmployeePanelsAccess(
            candidate,
            { workspaceId, employeeInstanceId: id, threadId },
            tx,
            { activeThread: true },
          ),
        ).toMatchObject({
          employeeVersionId: preset.employeeVersionId,
          employeeRevision: preset.employeeRevision,
        });
      };
      const sampled: {
        size: number;
        stage: string;
        queries: number;
        connections: number;
        borrowedWhileLocked: number;
        elapsedMs: number;
      }[] = [];
      async function measure<T>(
        size: number,
        stage: string,
        run: () => Promise<T>,
      ) {
        const original = db.options.debug;
        let queries = 0;
        const connections = new Set<number>();
        const transactions = new Set<number>();
        let borrowedWhileLocked = 0;
        db.options.debug = (connection, query) => {
          queries++;
          connections.add(connection);
          if (transactions.size && !transactions.has(connection))
            borrowedWhileLocked++;
          const statement = query.trim().toLowerCase();
          if (statement.startsWith('begin')) transactions.add(connection);
          if (statement === 'commit' || statement === 'rollback')
            transactions.delete(connection);
        };
        const started = performance.now();
        try {
          return await run();
        } finally {
          sampled.push({
            size,
            stage,
            queries,
            connections: connections.size,
            borrowedWhileLocked,
            elapsedMs: Math.round(performance.now() - started),
          });
          db.options.debug = original;
        }
      }
      async function checkContentGateReleased(
        table:
          | 'allrice_employee_instances'
          | 'allrice_employee_authored_skill_drafts',
        id: string,
        observe: (query: string) => boolean,
        preflight: () => Promise<unknown>,
      ) {
        const latch = () => {
          let resolve!: () => void;
          const promise = new Promise<void>((ready) => {
            resolve = ready;
          });
          return { promise, resolve };
        };
        const locked = latch();
        const unlock = latch();
        const waiting = latch();
        const holder = db.begin(async (tx) => {
          await tx`select id from ${tx(table)} where id=${id} for update`;
          locked.resolve();
          await unlock.promise;
        });
        const original = db.options.debug;
        let pending: Promise<unknown> | undefined;
        try {
          await Promise.race([locked.promise, holder]);
          db.options.debug = (_connection, query) => {
            if (observe(query)) waiting.resolve();
          };
          pending = preflight();
          void pending.catch(() => {});
          const stop = new AbortController();
          const timedOut = delay(2_000, undefined, {
            signal: stop.signal,
          }).then(() => {
            throw Error('Confirmation did not reach the expected row lock');
          });
          try {
            await Promise.race([
              waiting.promise,
              timedOut,
              pending.then(() => {
                throw Error('Confirmation passed a held row');
              }),
            ]);
          } finally {
            stop.abort();
          }
          await db.begin(async (tx) => {
            await tx`set local lock_timeout='1200ms'`;
            await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-content:${organizationId}`},0))`;
            // The writer is still pinned by holder. A different mutation
            // can now acquire the same organization content lock.
            expect(await tx`select 1`).toHaveLength(1);
          });
        } finally {
          db.options.debug = original;
          unlock.resolve();
          await holder;
          if (pending) await expect(pending).resolves.toBeNull();
        }
      }
      for (const size of [0, 1, 8, 50]) {
        async function stage(installationId?: string) {
          const name = `sql-scope-${size}`;
          const candidate = buildInput(
            name,
            `archive-${size}-${installationId ?? 'install'}`,
          );
          const version = installationId ? '1.1.0' : '1.0.0';
          const parsed = await parsePersonalSkill(
            Buffer.from(
              `---\nname: ${name}\ntitle: 核对记录\ndescription: 核对数据库访问预算。\nversion: ${version}\nexamples:\n  - 核对本周记录\n---\n\n${version} 核对记录。\n`,
            ),
          );
          const definition = {
            ...parsed.definition,
            card: { ...candidate.card, version },
          };
          const callId = randomUUID(),
            witnessId = await insertWitness(callId);
          const requestId = await db.begin((tx) =>
            stageEmployeeAuthoredSkill(
              tx,
              context,
              session,
              { runId, witnessId, callId },
              {
                ...candidate,
                definitionDigest: runtimePolicyDigest(definition),
                card: { ...candidate.card, version },
                ...(installationId
                  ? {
                      operation: 'update',
                      installationId,
                      changeSummary: '更新核对流程',
                    }
                  : { operation: 'create' }),
              },
              new AbortController().signal,
              { officialSkillNames: new Set() },
            ),
          );
          return {
            requestId,
            candidate,
            definition,
            originalText: parsed.originalText,
          };
        }
        const { requestId, candidate, definition, originalText } =
          await stage();
        const draft = await readEmployeeAuthoredSkillDraft(
          context,
          scope,
          requestId,
          { archive: true },
        );
        const objectId = randomUUID();
        const checksum = skillBytesChecksum(candidate.archive);
        await db`insert into allrice_storage_objects(id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,state)
          values(${objectId},${organizationId},${workspaceId},${personId},${`fixture/${objectId}.zip`},'memory','application/zip',${candidate.archive.byteLength},${checksum},'pending')`;
        const manifest = {
          schemaVersion: 1 as const,
          archiveObjectId: objectId,
          sourcePath: 'SKILL.md',
          resources: [],
        };
        const enabledEmployeeIds = targets.slice(0, size);
        if (enabledEmployeeIds[0])
          enabledEmployeeIds.push(enabledEmployeeIds[0].toUpperCase());
        enabledEmployeeIds.sort();
        const input = {
          instanceId: employeeInstanceId,
          requestId,
          attestationDigest: checksum,
          target: draft.target,
          originalText,
          definition,
          source: {
            kind: 'employee_authored',
            draftId: requestId,
            employeeInstanceId,
            employeeName: draft.view.employeeName,
            objectId,
            fileName: 'SKILL.md',
            originalChecksum: checksum,
            byteLength: candidate.archive.byteLength,
          },
          resourceManifest: {
            ...manifest,
            checksum: runtimePolicyDigest(manifest),
          },
          card: candidate.card,
          authored: { threadId, enabledEmployeeIds },
        };
        if (size === 8) {
          const target = targets[1]!;
          const preflight = () =>
            preparePersonalSkillBrowserConfirmation(context, input, authorize);
          await checkContentGateReleased(
            'allrice_employee_instances',
            employeeInstanceId,
            (query) =>
              query.includes('allrice_employee_instances where id=') &&
              query.includes('for share'),
            preflight,
          );
          await checkContentGateReleased(
            'allrice_employee_authored_skill_drafts',
            requestId,
            (query) =>
              query.includes('allrice_employee_authored_skill_drafts') &&
              query.includes('for update'),
            preflight,
          );
          await checkContentGateReleased(
            'allrice_employee_instances',
            target,
            (query) =>
              query.includes('allrice_employee_instances') &&
              query.includes('nowait'),
            preflight,
          );
        }
        await expect(
          measure(size, 'preflight', () =>
            preparePersonalSkillBrowserConfirmation(context, input, authorize),
          ),
        ).resolves.toBeNull();
        const confirmed = await measure(size, 'confirm', () =>
          confirmPersonalSkillBrowser(context, input, authorize),
        );
        expect(confirmed?.skill.bindings).toHaveLength(size);
        if (!confirmed) throw Error('Missing authored Skill receipt');
        const replay = await measure(size, 'replay', () =>
          replayEmployeeAuthoredSkillConfirmation(
            context,
            {
              instanceId: employeeInstanceId,
              threadId,
              requestId,
              enabledEmployeeIds,
            },
            authorize,
          ),
        );
        expect(replay).toEqual(confirmed.skill);
        await expect(
          measure(size, 'final receipt', () =>
            assertEmployeeAuthoredSkillReceiptCurrent(
              context,
              scope,
              requestId,
              confirmed.skill,
            ),
          ),
        ).resolves.toBeUndefined();
        const upgrade = await stage(replay.id);
        await measure(size, 'update preview', async () => {
          const preview = await readEmployeeAuthoredSkillDraft(
            context,
            scope,
            upgrade.requestId,
          );
          expect(preview.view.operation).toBe('update');
          if (!preview.recheckImpact) throw Error('Missing final update proof');
          await preview.recheckImpact();
        });
        if (size === 50) {
          // The POST has already committed. Revoking a different selected
          // employee must block delivery without changing the installation.
          await db`update allrice_employee_instances set archived_at=clock_timestamp()
            where id=${targets[49]!}`;
          for (const receipt of [confirmed.skill, replay])
            await expect(
              assertEmployeeAuthoredSkillReceiptCurrent(
                context,
                scope,
                requestId,
                receipt,
              ),
            ).rejects.toMatchObject({ code: 'authorization_denied' });
          const [installed] =
            await db`select current_version_id from allrice_personal_skill_installations
            where id=${confirmed.skill.id}`;
          expect(installed?.current_version_id).toBe(confirmed.skill.versionId);
        }
      }
      console.info('AUTHORED_SKILL_SQL', JSON.stringify(sampled));
      for (const stage of [
        'preflight',
        'confirm',
        'replay',
        'update preview',
        'final receipt',
      ]) {
        const samples = sampled.filter((sample) => sample.stage === stage);
        expect(samples.map(({ queries }) => queries).slice(1)).toEqual(
          Array(3).fill(samples[1]!.queries),
        );
        expect(
          samples.every(
            ({ connections, borrowedWhileLocked }) =>
              borrowedWhileLocked === 0 &&
              (stage === 'update preview' || connections === 1),
          ),
        ).toBe(true);
      }
    }, 20_000);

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
          // The probe must use a different connection from staging, and its
          // lock must leave with that transaction even when the pool is warm.
          const [probe] = await db.begin(
            (probeTx) =>
              probeTx<{ locked: boolean }[]>`
              select pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) as locked`,
          );
          if (!probe?.locked) lockHeldDuringRead = true;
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
