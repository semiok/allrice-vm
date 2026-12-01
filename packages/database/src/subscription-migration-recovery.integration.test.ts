import * as capabilityRegistry from './capabilities/capability-registry.ts';
import * as modelPool from './providers/model-pool.ts';
import * as organizationContext from './employees/organization-context.ts';
import * as employeeInstances from './employees/employee-instances.ts';
import * as employeeRuntimeContent from './employees/employee-runtime-content.ts';
import * as personalSkills from './employees/personal-skills.ts';
import * as userPreferences from './user-preferences.ts';
import * as sandboxExecutionPolicy from './sandbox-execution-policy.ts';
import * as nativeContextRetirement from './conversation/native-context-retirement.ts';
import * as queue from './execution/queue.ts';
/** Incremental 0096 -> 0097/0098 on an owned PG schema containing old data.
 * Exercises actual SQL and production readers/writers after pool restart.
 * No provider, credentials, running environment, downgrade or model replay.
 * Legacy SQL projections prove column compatibility, NOT old binary safety.
 * Five ordered stages of ONE migration journey: run this entire file without
 * name filtering or shuffle. They are not five independent migrations.
 */
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  RouteDecisionSchema,
  resolveSubscriptionSnapshot,
  SessionModelSnapshotSchema,
  type CodexSubscriptionQuotaSnapshot,
} from '@allrice/contracts';
import { createP27CodexWorkerFixture } from '../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import { closeDatabase, getDatabase } from './core/client.ts';
import {
  recordRouteDecision,
  completeRouteDecision,
} from './execution/route-decision.ts';
import {
  freezeRouteSubscriptionSnapshot,
  verifyRouteSubscriptionSnapshot,
} from './execution/route-subscription.ts';
import {
  getOrganizationModelQuota,
  assertQuotaAvailable,
} from './providers/model-governance.ts';
import {
  getCodexProviderStatus,
  recordCodexProviderStatus,
} from './providers/status.ts';
import { assertSubscriptionQuotaNotExhausted } from '../../../apps/worker/src/subscription-quota-admission.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import {
  isPlatformQualityJobAuthorized,
  platformQualityCompletionAllowed,
} from './platform-quality.ts';
import type { JobRow } from './queue/row-mappers.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

integration('subscription incremental migration and cold SQL readers', () => {
  let fixture: Awaited<ReturnType<typeof createP27CodexWorkerFixture>>;
  let task: Awaited<ReturnType<typeof fixture.prepareOrdinaryTask>>;
  let decision: ReturnType<typeof RouteDecisionSchema.parse>;
  let subscription: NonNullable<ReturnType<typeof resolveSubscriptionSnapshot>>;
  let history: unknown;
  let shadow: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let shadowSchema: string;
  let shadowBefore: unknown;
  let publicBefore: unknown;
  const historicId = randomUUID();
  const migration = (name: string) =>
    readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  const proofInput = (id = decision.id) => ({
    organizationId: fixture.organizationId,
    workspaceId: fixture.workspaceId,
    decisionId: id,
    snapshot: subscription,
  });
  const verifyInput = () => ({
    ...proofInput(),
    runId: task.runId,
  });
  async function ledgerHistory() {
    const [row] = await fixture.db`
      select to_jsonb(d) as route, to_jsonb(l) as ledger
      from allrice_route_decisions d join allrice_model_usage_ledger l
        on l.route_decision_id=d.id where d.id=${historicId}`;
    return row;
  }
  async function restartPool() {
    const old = getDatabase();
    await closeDatabase();
    const fresh = getDatabase();
    expect(fresh).not.toBe(old);
    const [scope] = await fresh`select current_schema() as schema,
      current_schemas(false) as search_path`;
    expect(scope!.schema).toBe(fixture.schema);
    expect(scope!.search_path).toEqual([fixture.schema]);
    return fresh;
  }

  // Only server-side row hashes and relation/column identity leave PostgreSQL.
  // public is observed, never seeded, changed or dropped. The owned shadow
  // supplies deterministic real 0098 tables even on an otherwise empty local DB.
  async function fallbackFingerprint(schema: string) {
    if (schema !== 'public' && !/^p25_[a-f0-9]{32}$/.test(schema))
      throw Error('Unexpected fallback schema');
    const result = [];
    for (const table of [
      'allrice_route_subscription_snapshots',
      'allrice_provider_status',
      'allrice_route_decisions',
      'allrice_model_usage_ledger',
    ]) {
      const [relation] = await shadow.db`select c.oid::text as oid,
        (select jsonb_agg(jsonb_build_array(a.attname, a.atttypid, a.attnotnull)
          order by a.attnum) from pg_attribute a
          where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped) as columns
        from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname=${schema} and c.relname=${table}
          and c.relkind in ('r','p')`;
      const rows = relation
        ? await shadow.db.unsafe(`select count(*)::int as count,
            encode(sha256(convert_to(coalesce(string_agg(row_hash, '' order by row_hash), ''), 'UTF8')), 'hex') as digest
            from (select encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') as row_hash
              from "${schema}"."${table}" t) rows`)
        : [];
      result.push({ table, relation: relation ?? null, rows: [...rows] });
    }
    return result;
  }

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_CODEX_TOKEN_POLICY', 'enforce'); // Historical migration/rollback coverage.
    vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '0');
    vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');
    expect(process.env.DATABASE_URL).toBeUndefined();
    shadow = await createRuntimeFixtureDatabase();
    const [shadowScope] = await shadow.db`select current_schema() as schema`;
    shadowSchema = shadowScope!.schema;
    await shadow.db`insert into allrice_provider_status
      (provider,auth_mode,status,detail_code,checked_at,subscription_quota)
      values('codex','chatgpt_subscription','connected',
        'synthetic-ci-fallback-sentinel',now(),'{"sentinel":"must-not-change"}')
      on conflict(provider,subscription_slot) do update set status=excluded.status,
        detail_code=excluded.detail_code,checked_at=excluded.checked_at,
        subscription_quota=excluded.subscription_quota`;
    shadowBefore = await fallbackFingerprint(shadowSchema);
    publicBefore = await fallbackFingerprint('public');
    fixture = await createP27CodexWorkerFixture({
      throughMigration: '0096_assistant_pricing.sql',
      allowCiDatabase: true,
    });
    // Orthogonal account-slot schema needed by today's provider readers.
    await fixture.db.unsafe(
      await migration('0121_codex_subscription_slots.sql'),
    );
    const expectHistoricalSchema = async () => {
      const futureColumns = await fixture.db`
        select column_name from information_schema.columns
        where table_schema=current_schema()
          and (table_name, column_name) in (
            ('allrice_chat_sessions', 'execution_generation'),
            ('allrice_employee_model_policies', 'implicit_default')
          )`;
      expect(futureColumns).toEqual([]);
    };
    await expectHistoricalSchema();
    // This seed represents a Run created by the 0096 binary, before company
    // profiles existed. Only omit that future optional snapshot field while
    // constructing legacy data; all subscription readers/writers remain real.
    const legacyContext = vi
      .spyOn(organizationContext, 'readEmployeeOrganizationContext')
      .mockResolvedValueOnce(undefined);
    // A 0096-era Run predates instances. Omit only that future optional field
    // during historical seeding; never add current tables to this checkpoint
    // or relax production instance admission on an incompletely migrated DB.
    const legacyInstance = vi
      .spyOn(employeeInstances, 'prepareEmployeeInstanceSnapshot')
      .mockResolvedValueOnce(undefined as never);
    // Likewise the 0096 binary did not create a layered content binding. Keep
    // the historical seed exact without teaching production to skip admission.
    const legacyContent = vi
      .spyOn(employeeRuntimeContent, 'prepareEmployeeRuntimeContent')
      .mockResolvedValueOnce(undefined as never);
    // A 0096-era Run has neither a personal instance nor private Skill tables.
    // Omit only this future snapshot boundary while constructing the old seed;
    // real admission still requires the instance and current personal tables.
    const legacyPersonalSkills = vi
      .spyOn(personalSkills, 'freezePersonalSkills')
      .mockImplementationOnce(async (_context, _instance, base) => ({
        ...base,
        personalSkills: undefined,
      }));
    // A 0096-era Run predates personal preferences (0109) and their native
    // snapshot (0223). Omit only this future field while seeding old data;
    // current admission still requires the fully migrated schema.
    const legacyPreferences = vi
      .spyOn(userPreferences, 'freezeNativePreferences')
      .mockResolvedValueOnce(undefined as never);
    // The 0096 seed also predates the optional sandbox budget snapshot. Keep
    // its schema historical; production must still require migration 0171.
    const legacySandboxPolicy = vi
      .spyOn(sandboxExecutionPolicy, 'freezeSandboxExecutionPolicy')
      .mockResolvedValueOnce(undefined as never);
    // Historical employee-row seeding must not consult future native admission
    // tables. Observe without mocking so an accidental read fails closed.
    const legacyRetirement = vi.spyOn(
      nativeContextRetirement,
      'nativeContextExecutionRetired',
    );
    // This synthetic tenant manifest has no platform publication. Its historical
    // seed must not consult the later immutable version-source registry either.
    const legacyPublication = vi
      .spyOn(employeeInstances, 'readEmployeeVersionPublication')
      .mockResolvedValueOnce(undefined);
    // This historical employee has no Workflow/Knowledge bindings. The 0096
    // directory therefore resolves empty, before scoped reference ownership
    // existed. Do not add future columns or production old-schema fallbacks.
    expect(
      (
        await fixture.db`select count(*)::int n from allrice_employee_knowledge_bindings where employee_id=${fixture.employeeId}`
      )[0]!.n,
    ).toBe(0);
    expect(
      (
        await fixture.db`select count(*)::int n from allrice_employee_workflow_bindings where employee_id=${fixture.employeeId}`
      )[0]!.n,
    ).toBe(0);
    const legacyCapabilities = vi
      .spyOn(capabilityRegistry, 'resolveEmployeeCapabilitiesForRun')
      .mockResolvedValueOnce({
        employeeId: fixture.employeeId,
        agentSkills: [],
        workflows: [],
        knowledge: [],
      });
    // The 0096 snapshot used a seeded employee policy. The current session
    // freezer also writes 0267's account default flag; isolate that writer at
    // this historical seed and persist a real 0031 session snapshot.
    const legacyModels = vi
      .spyOn(modelPool, 'freezeSessionModelSnapshot')
      .mockImplementationOnce(async (input) => {
        expect(input).toMatchObject({
          organizationId: fixture.organizationId,
          workspaceId: fixture.workspaceId,
          employeeVersionId: fixture.employeeVersionId,
        });
        const [policy] = await fixture.db`
          select revision from allrice_employee_model_policies
          where organization_id=${input.organizationId}
            and workspace_id=${input.workspaceId}
            and employee_id=${fixture.employeeId}
            and connection_id=${fixture.connectionId}
            and model_catalog_entry_id=${fixture.catalogId}`;
        const snapshot = SessionModelSnapshotSchema.parse({
          schemaVersion: 1,
          sessionId: input.sessionId,
          employeeId: fixture.employeeId,
          policyRevision: policy?.revision,
          connectionId: fixture.connectionId,
          modelCatalogEntryId: fixture.catalogId,
          harness: 'dsh',
          provider: 'openai-codex',
          authMode: 'chatgpt_subscription',
          model: 'gpt-5.6-luna',
          reasoningEffort: 'low',
          credentialReference: 'deployment:codex-default',
          baseUrl: null,
          fallbackPolicy: 'disabled',
          fallbackTargets: [],
          fallbackOn: [],
          runLimits: fixture.runLimits,
          resolvedFallbacks: [],
          frozenAt: new Date().toISOString(),
        });
        await fixture.db`
          insert into allrice_session_model_snapshots (
            session_id, organization_id, workspace_id, employee_id,
            policy_revision, connection_id, model_catalog_entry_id, snapshot,
            frozen_at
          ) values (
            ${snapshot.sessionId}, ${input.organizationId}, ${input.workspaceId},
            ${snapshot.employeeId}, ${snapshot.policyRevision}, ${snapshot.connectionId},
            ${snapshot.modelCatalogEntryId}, ${fixture.db.json(snapshot)}, ${snapshot.frozenAt}
          )`;
        return snapshot;
      });
    // Observe the real functions without replacing their implementation. Old
    // SQL data preparation must not enter today's post-0249 admission path.
    const currentEnqueue = vi.spyOn(queue, 'enqueueRun');
    const currentClaim = vi.spyOn(queue, 'claimNextJob');
    const currentStart = vi.spyOn(queue, 'startClaimedJob');
    try {
      task = await fixture.prepareOrdinaryTask('Migration fixture. No model.');
      await expectHistoricalSchema();
      expect(currentEnqueue).not.toHaveBeenCalled();
      expect(currentClaim).not.toHaveBeenCalled();
      expect(currentStart).not.toHaveBeenCalled();
      // The 0096 SQL contract is real persisted state, not a fake claim result:
      // tenant/owner/Run links, private frozen policy, one attempt, complete
      // lease and matching running timestamps all precede the expand phase.
      const [seed] =
        await fixture.db`select r.state,r.visibility,e.status as employee_status,
        j.status as job_status,j.attempt,j.max_attempts,j.worker_id,j.lease_token,
        j.run_id=${task.runId} and e.run_id=r.id and r.id=j.run_id
          and r.organization_id=j.organization_id and r.organization_id=e.organization_id
          and r.workspace_id=j.workspace_id and r.workspace_id=e.workspace_id
          and r.owner_id=j.owner_id and r.owner_id=e.owner_id as same_scope,
        r.organization_id=${fixture.organizationId} and r.workspace_id=${fixture.workspaceId}
          and r.owner_id=${fixture.ownerId} as expected_scope,
        r.policy_snapshot_id=p.id and p.organization_id=r.organization_id
          and p.subject_id=r.owner_id and p.version=1
          and e.execution_snapshot->'tenantContext'->>'policySnapshotId'=p.id::text as frozen_policy,
        j.claimed_at is not null and j.heartbeat_at=j.claimed_at
          and j.lease_expires_at=j.claimed_at+interval '30 seconds'
          and r.started_at=j.claimed_at and e.started_at=r.started_at
          and j.created_at=j.claimed_at and j.available_at=j.created_at
          and j.timeout_at>j.created_at and p.issued_at=j.created_at
          and p.expires_at=j.timeout_at+interval '24 hours' as times_match,
        e.session_id=${task.sessionId} and e.user_message_id=${task.userMessageId}
          and e.assistant_message_id=${task.assistantMessageId}
          and e.employee_assignment_id=${fixture.assignmentId}
          and e.employee_version_id=${fixture.employeeVersionId} as employee_links,
        j.payload as payload,r.input as run_input,r.execution_spec as execution_spec,
        p.payload as policy_payload
        from allrice_runs r join allrice_jobs j on j.run_id=r.id
          join allrice_employee_runs e on e.run_id=r.id
          join allrice_policy_snapshots p on p.id=r.policy_snapshot_id
        where r.id=${task.runId}`;
      expect(seed).toMatchObject({
        state: 'running',
        visibility: 'private',
        employee_status: 'running',
        job_status: 'running',
        attempt: 1,
        max_attempts: 1,
        worker_id: task.workflowLease.workerId,
        lease_token: task.workflowLease.leaseToken,
        same_scope: true,
        expected_scope: true,
        frozen_policy: true,
        times_match: true,
        employee_links: true,
        execution_spec: {
          schemaVersion: 1,
          handler: 'allrice.employee.run',
          employeeVersionId: fixture.employeeVersionId,
          provider: 'codex',
        },
      });
      expect(seed!.payload).toEqual(task.execution.payload);
      expect(seed!.run_input).toEqual(task.execution.payload.input);
      expect(seed!.policy_payload).toEqual({
        memberships: task.execution.context.policySnapshot.memberships,
        grants: task.execution.context.policySnapshot.grants,
      });
      expect(task.execution.context).toMatchObject({
        runId: task.runId,
        jobId: task.workflowLease.jobId,
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        worker: { type: 'worker', id: task.workflowLease.workerId },
        delegatedBy: { type: 'user', id: fixture.ownerId },
      });
      expect(task.execution.job).toMatchObject({
        id: task.workflowLease.jobId,
        status: 'running',
        attempt: 1,
        lease: {
          workerId: task.workflowLease.workerId,
          token: task.workflowLease.leaseToken,
        },
      });
      const events =
        await fixture.db`select sequence,event_type,payload from allrice_run_events
        where run_id=${task.runId} order by sequence`;
      expect(events).toEqual([
        {
          sequence: 0,
          event_type: 'run.created',
          payload: {
            jobId: task.workflowLease.jobId,
            status: 'queued',
            availableAt: task.execution.job.availableAt,
          },
        },
        {
          sequence: 1,
          event_type: 'run.started',
          payload: {
            jobId: task.workflowLease.jobId,
            workerId: task.workflowLease.workerId,
            attempt: 1,
          },
        },
      ]);
      expect(
        await fixture.db`select sequence,event_type,payload from allrice_employee_run_steps
        where run_id=${task.runId} order by sequence`,
      ).toEqual(events);
      // Seed old data without installing future native admission tables/columns.
      // The incremental subscription journey must still begin at real 0096.
      const [historical] = await fixture.db`
        select to_regclass('allrice_native_context_retirements') is null as no_retirements,
          to_regclass('allrice_user_preferences') is null as no_preferences,
          not exists (
            select 1 from information_schema.columns
            where table_schema=current_schema() and table_name='allrice_employee_runs'
              and column_name='native_execution_binding'
          ) as no_execution_binding,
          to_jsonb(e) as employee_run
        from allrice_employee_runs e where run_id=${task.runId}`;
      expect(historical!.no_retirements).toBe(true);
      expect(historical!.no_preferences).toBe(true);
      expect(historical!.no_execution_binding).toBe(true);
      expect(historical!.employee_run.status).toBe('running');
      for (const [column, frozen] of [
        ['provider_snapshot', task.binding.providerSnapshot],
        ['skill_bindings', task.binding.skillBindings],
        ['native_skills', task.binding.nativeSkills],
        ['prompt_snapshot', task.binding.promptSnapshot],
      ] as const)
        expect(historical!.employee_run[column]).toEqual(
          JSON.parse(JSON.stringify(frozen)),
        );
      expect(historical!.employee_run.prompt_snapshot).not.toHaveProperty(
        'personalIdentity',
      );
      expect(historical!.employee_run.execution_snapshot).not.toHaveProperty(
        'nativePreferences',
      );
      expect(historical!.employee_run.execution_snapshot.modelSnapshot).toEqual(
        JSON.parse(
          JSON.stringify(task.binding.executionSnapshot.modelSnapshot),
        ),
      );
      expect(
        JSON.parse(JSON.stringify(task.binding.executionSnapshot)),
      ).not.toHaveProperty('instance');
      expect(
        task.binding.executionSnapshot.capabilitySnapshot.bindings.toolNames,
      ).not.toContain('workspace.employee.profile.update');
      expect(legacyModels).toHaveBeenCalledTimes(1);
      expect(legacyInstance).toHaveBeenCalledTimes(1);
      expect(legacyCapabilities).toHaveBeenCalledTimes(1);
      expect(legacyContent).toHaveBeenCalledTimes(1);
      expect(legacyPersonalSkills).toHaveBeenCalledTimes(1);
      expect(legacyPreferences).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(JSON.stringify(task.binding.executionSnapshot)),
      ).not.toHaveProperty('personalSkills');
      expect(
        task.binding.executionSnapshot.capabilitySnapshot.bindings.toolNames,
      ).not.toContain('workspace.personal_skill.install');
      expect(legacySandboxPolicy).toHaveBeenCalledTimes(1);
      expect(legacyRetirement).not.toHaveBeenCalled();
      expect(
        JSON.parse(JSON.stringify(task.binding.executionSnapshot)),
      ).not.toHaveProperty('sandboxExecutionPolicy');
      expect(legacyPublication).toHaveBeenCalledTimes(1);
    } finally {
      legacyContext.mockRestore();
      legacyInstance.mockRestore();
      legacyContent.mockRestore();
      legacyPersonalSkills.mockRestore();
      legacyPreferences.mockRestore();
      legacySandboxPolicy.mockRestore();
      legacyRetirement.mockRestore();
      legacyPublication.mockRestore();
      legacyModels.mockRestore();
      legacyCapabilities.mockRestore();
      currentEnqueue.mockRestore();
      currentClaim.mockRestore();
      currentStart.mockRestore();
    }
    const frozen = task.binding.executionSnapshot.modelSnapshot!;
    decision = RouteDecisionSchema.parse({
      schemaVersion: 1,
      id: randomUUID(),
      runId: task.runId,
      organizationId: fixture.organizationId,
      workspaceId: fixture.workspaceId,
      actorId: fixture.ownerId,
      employeeId: fixture.employeeId,
      inputChecksum: `sha256:${'a'.repeat(64)}`,
      candidates: [
        {
          id: 'direct:migration',
          kind: 'direct',
          name: 'Migration fixture',
          bindingId: null,
          requiredCapabilities: ['model:invoke'],
          risk: 'low',
          requiresApproval: false,
          authorized: true,
          exclusionReason: null,
          score: 1,
        },
      ],
      selectedKind: 'direct',
      selectedCandidateId: 'direct:migration',
      harness: 'dsh',
      provider: 'openai-codex',
      model: frozen.model,
      modelConnectionId: fixture.connectionId,
      modelCatalogEntryId: fixture.catalogId,
      modelPolicyRevision: frozen.policyRevision,
      generation: 1,
      attempt: 2,
      reasonCodes: ['direct_no_capability_match'],
      createdAt: new Date().toISOString(),
    });
    subscription = resolveSubscriptionSnapshot({
      sessionId: task.sessionId,
      modelSnapshot: frozen,
      decision,
      providerSnapshot: {
        provider: 'dsh',
        route: 'openai-codex',
        authMode: 'platform_subscription',
        model: frozen.model,
        credentialReference: frozen.credentialReference!,
        baseUrl: null,
        reasoningEffort: frozen.reasoningEffort,
      },
    })!;
    expect(subscription).toBeDefined();
    await recordRouteDecision(
      { ...decision, id: historicId, attempt: 1 },
      fixture.db,
    );
    // Seed the OLD schema, before either additive migration is applied.
    await fixture.db`update allrice_route_decisions set status='succeeded',
      input_tokens=10,output_tokens=2,cost_cents=null,usage_complete=true,
      cache_usage_known=false,completed_at=now() where id=${historicId}`;
    await fixture.db`insert into allrice_model_usage_ledger(
      id,organization_id,workspace_id,route_decision_id,connection_id,
      model_catalog_entry_id,status,input_tokens,cached_input_tokens,output_tokens,
      cost_cents,usage_complete,cache_usage_known,occurred_at)
      values(${randomUUID()},${fixture.organizationId},${fixture.workspaceId},
        ${historicId},${fixture.connectionId},${fixture.catalogId},'succeeded',
        10,0,2,null,true,false,now())`;
    await fixture.db`insert into allrice_provider_status(
      provider,auth_mode,status,cli_version,detail_code,checked_at)
      values('codex','chatgpt_subscription','connected','old-fixture',
        'legacy-status-before-quota',now()-interval '1 minute')
      on conflict(provider,subscription_slot) do update set status=excluded.status,
        cli_version=excluded.cli_version,detail_code=excluded.detail_code,
        checked_at=excluded.checked_at`;
    history = await ledgerHistory();
  }, 60_000);

  afterAll(async () => {
    try {
      if (fixture)
        expect(await fixture.close()).toMatchObject({
          globalDatabaseClosed: true,
          databaseEnvironmentRestored: true,
          fixture: {
            schemaRemoved: true,
            storageRemoved: true,
            databaseClosed: true,
            adminClosed: true,
          },
        });
    } finally {
      try {
        if (shadow)
          expect(await shadow.close()).toMatchObject({
            schemaRemoved: true,
            storageRemoved: true,
            databaseClosed: true,
            adminClosed: true,
          });
      } finally {
        vi.unstubAllEnvs();
      }
    }
  }, 30_000);

  afterEach(async () => {
    if (shadowBefore)
      expect(await fallbackFingerprint(shadowSchema)).toEqual(shadowBefore);
    if (publicBefore)
      expect(await fallbackFingerprint('public')).toEqual(publicBefore);
  });

  it('reproduces fully migrated fallback visibility without borrowing or mutating its tables', async () => {
    await fixture.db.begin(async (tx) => {
      // Read-only recreation of the old path bug, using only an owned shadow
      // instead of adding any table or sentinel to the real public schema.
      await tx`set transaction read only`;
      await tx`select set_config('search_path', ${`${fixture.schema},${shadowSchema},public`}, true)`;
      const [leak] = await tx`select current_schema() as schema,
        to_regclass('allrice_route_subscription_snapshots')::oid =
          to_regclass(${`${shadowSchema}.allrice_route_subscription_snapshots`})::oid as fallback_visible,
        to_regclass(${`${fixture.schema}.allrice_route_subscription_snapshots`}) is null as owned_absent`;
      expect(leak).toEqual({
        schema: fixture.schema,
        fallback_visible: true,
        owned_absent: true,
      });
    });
    for (const db of [fixture.db, getDatabase()]) {
      const [scope] = await db`select current_schemas(false) as search_path,
        to_regclass('allrice_route_subscription_snapshots') is null as proof_absent`;
      expect(scope).toEqual({
        search_path: [fixture.schema],
        proof_absent: true,
      });
    }
    await fixture.db.begin(async (tx) => {
      const [job] = await tx<JobRow[]>`select * from allrice_jobs
        where id=${task.workflowLease.jobId}`;
      expect(await isPlatformQualityJobAuthorized(tx, job!)).toBe(true);
      expect(await platformQualityCompletionAllowed(tx, job!)).toBe(true);
      // An ordinary job cannot claim QA authority, including empty markers.
      for (const input of [
        { qualityRequestId: null },
        { qualityInputDigest: '' },
      ]) {
        expect(
          await isPlatformQualityJobAuthorized(tx, {
            ...job!,
            payload: { type: 'allrice.employee.run', input },
          }),
        ).toBe(false);
      }
    });
  });

  it('rolls back an interrupted expand transaction, then applies both SQL files without rewriting history', async () => {
    const { db } = fixture;
    const assertOldSchema = async () => {
      const [row] = await db`select
        to_regclass(${`${fixture.schema}.allrice_route_subscription_snapshots`}) is null as proof_absent,
        not exists(select 1 from information_schema.columns
          where table_schema=${fixture.schema} and table_name='allrice_provider_status'
          and column_name='subscription_quota') as quota_absent,
        not exists(select 1 from information_schema.columns
          where table_schema=${fixture.schema} and table_name='allrice_chat_sessions'
          and column_name='execution_generation') as generation_absent`;
      expect(row).toEqual({
        proof_absent: true,
        quota_absent: true,
        generation_absent: true,
      });
    };
    await assertOldSchema();
    const proofSql = await migration('0097_route_subscription_snapshots.sql');
    const quotaSql = await migration('0098_codex_subscription_quota.sql');
    await expect(
      db.begin(async (tx) => {
        await tx.unsafe(proofSql);
        await tx.unsafe(quotaSql);
        throw Error('synthetic_expand_interrupted_before_commit');
      }),
    ).rejects.toThrow('synthetic_expand_interrupted_before_commit');
    await assertOldSchema();
    expect(await ledgerHistory()).toEqual(history);
    await db.begin(async (tx) => {
      await tx.unsafe(proofSql);
      await tx.unsafe(quotaSql);
    });
    const [beforeRemaining] = await db`select not exists(
      select 1 from information_schema.columns
      where table_schema=current_schema() and table_name='allrice_chat_sessions'
        and column_name='execution_generation'
    ) as generation_absent`;
    expect(beforeRemaining).toEqual({ generation_absent: true });
    expect(await ledgerHistory()).toEqual(history);
    // Keep the exact 0097/0098 interruption checkpoints above. Current binary
    // readers also require later additive tables (including method-test route
    // bindings), so advance this owned schema before exercising those readers.
    // The account-slot migration was applied explicitly during legacy seeding.
    const remainingMigrations = (
      await readdir(new URL('../migrations/', import.meta.url))
    )
      .filter(
        (name) =>
          name.endsWith('.sql') &&
          name > '0098_codex_subscription_quota.sql' &&
          name !== '0121_codex_subscription_slots.sql',
      )
      .sort();
    await db.begin(async (tx) => {
      for (const name of remainingMigrations)
        await tx.unsafe(await migration(name));
    });
    const [migratedChat] =
      await db`select execution_generation from allrice_chat_sessions
      where id=${task.sessionId} and organization_id=${fixture.organizationId}
        and workspace_id=${fixture.workspaceId} and owner_id=${fixture.ownerId}`;
    expect(migratedChat).toEqual({ execution_generation: '3.x' });
    // The seed-only omission is gone: the current reader now uses the actual
    // newly migrated table, while the original chat and ledger remain intact.
    expect(
      vi.isMockFunction(nativeContextRetirement.nativeContextExecutionRetired),
    ).toBe(false);
    expect(
      await nativeContextRetirement.nativeContextExecutionRetired(
        db,
        'chat',
        task.sessionId,
      ),
    ).toBe(false);
    expect(await ledgerHistory()).toEqual(history);
    expect(await getCodexProviderStatus()).toMatchObject({
      status: 'connected',
      detailCode: 'legacy-status-before-quota',
      quota: null,
    });
    expect(
      await getOrganizationModelQuota(fixture.organizationId),
    ).toMatchObject({
      usedTokens: 12,
      subscriptionRuns: 0,
      unknownCostRuns: 1,
      usedCostCents: null,
      usageComplete: true,
      cacheUsageKnown: false,
    });
    await expect(
      freezeRouteSubscriptionSnapshot(proofInput(historicId), db),
    ).rejects.toThrow('FREEZE_TOO_LATE');
  });

  it('persists verified N/A proof across pool restart; current writer rejects mutation or zero-cost completion', async () => {
    await recordRouteDecision(decision, fixture.db);
    const proof = await freezeRouteSubscriptionSnapshot(
      proofInput(),
      fixture.db,
    );
    expect(proof.frozen).toBe(true);
    const before =
      await fixture.db`select * from allrice_route_subscription_snapshots
      where route_decision_id=${decision.id}`;
    const cold = await restartPool();
    expect(await verifyRouteSubscriptionSnapshot(verifyInput(), cold)).toEqual({
      snapshotDigest: proof.snapshotDigest,
    });
    expect(
      await cold`select * from allrice_route_subscription_snapshots
      where route_decision_id=${decision.id}`,
    ).toEqual(before);
    await expect(cold`update allrice_route_subscription_snapshots set snapshot=snapshot
      where route_decision_id=${decision.id}`).rejects.toThrow('IMMUTABLE');
    await expect(cold`delete from allrice_route_subscription_snapshots
      where route_decision_id=${decision.id}`).rejects.toThrow('IMMUTABLE');
    const outcome = {
      decisionId: decision.id,
      status: 'succeeded' as const,
      inputTokens: 30,
      cachedInputTokens: 0,
      outputTokens: 4,
      costCents: null,
      usageComplete: true,
      cacheUsageKnown: false,
      errorCode: null,
      completedAt: new Date().toISOString(),
    };
    await expect(
      completeRouteDecision(
        {
          organizationId: fixture.organizationId,
          workspaceId: fixture.workspaceId,
          outcome: { ...outcome, costCents: 0 },
        },
        cold,
      ),
    ).rejects.toThrow('cannot record a monetary charge');
    await completeRouteDecision(
      {
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        outcome,
      },
      cold,
    );
    const afterRestart = await restartPool();
    expect(
      await getOrganizationModelQuota(fixture.organizationId, afterRestart),
    ).toMatchObject({
      usedTokens: 46,
      usedRuns: 2,
      subscriptionRuns: 1,
      unknownCostRuns: 1,
      usedCostCents: null,
      usageComplete: true,
    });
    const [row] =
      await afterRestart`select d.cost_cents as route_cost,l.cost_cents as ledger_cost,
      s.snapshot_digest from allrice_route_decisions d
      join allrice_model_usage_ledger l on l.route_decision_id=d.id
      join allrice_route_subscription_snapshots s on s.route_decision_id=d.id
      where d.id=${decision.id}`;
    expect(row).toEqual({
      route_cost: null,
      ledger_cost: null,
      snapshot_digest: proof.snapshotDigest,
    });
    // An old projection can read NULL, but cannot distinguish its applicability.
    // Therefore this is not permission to redeploy a pre-0097 Worker.
    const [legacy] =
      await afterRestart`select count(*) filter(where cost_cents is null)::int
      as null_cost_rows from allrice_model_usage_ledger where organization_id=${fixture.organizationId}`;
    expect(legacy!.null_cost_rows).toBe(2);
    expect(await ledgerHistory()).toEqual(history);
  });

  it('retains exhausted quota through cold reads and an old status writer, then fences account changes', async () => {
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const accountA = `sha256:${'a'.repeat(64)}`;
    const accountB = `sha256:${'b'.repeat(64)}`;
    const quota: CodexSubscriptionQuotaSnapshot = {
      source: 'codex_app_server',
      status: 'available',
      checkedAt: at(-3000),
      accountFingerprint: accountA,
      detailCode: 'codex_quota_read',
      buckets: [
        {
          limitId: 'codex',
          limitReached: true,
          windows: [
            {
              slot: 'primary',
              status: 'available',
              usedPercent: 100,
              windowDurationMins: 10080,
              resetsAt: Math.floor(now / 1000) + 3600,
            },
            {
              slot: 'secondary',
              status: 'unknown',
              usedPercent: null,
              windowDurationMins: null,
              resetsAt: null,
            },
          ],
        },
      ],
    };
    const status = (
      probe: number,
      snapshot: CodexSubscriptionQuotaSnapshot | null,
    ) => ({
      provider: 'codex' as const,
      authMode: 'chatgpt_subscription' as const,
      status: 'connected' as const,
      cliVersion: 'synthetic',
      detailCode: 'migration-read',
      checkedAt: at(probe),
      quota: snapshot,
    });
    await recordCodexProviderStatus(status(-4000, quota));
    const cold = await restartPool();
    const coldStatus = await getCodexProviderStatus();
    expect(coldStatus.quota).toEqual(quota);
    expect(() =>
      assertSubscriptionQuotaNotExhausted(coldStatus.quota, now),
    ).toThrow(
      expect.objectContaining({ code: 'CODEX_SUBSCRIPTION_QUOTA_EXHAUSTED' }),
    );
    // Column-list legacy writes must not clear a stored observation.
    await cold`update allrice_provider_status set detail_code='legacy-status-only',
      checked_at=${new Date(at(-2000))} where provider='codex'`;
    expect((await getCodexProviderStatus()).quota).toEqual(quota);
    await recordCodexProviderStatus(
      status(-1000, {
        source: 'codex_app_server',
        status: 'error',
        checkedAt: at(-500),
        accountFingerprint: null,
        detailCode: 'codex_quota_rpc_failed',
        buckets: [],
      }),
    );
    const failedReadStatus = await getCodexProviderStatus();
    expect(failedReadStatus.quota).toEqual(quota);
    expect(() =>
      assertSubscriptionQuotaNotExhausted(failedReadStatus.quota, now),
    ).toThrow(
      expect.objectContaining({ code: 'CODEX_SUBSCRIPTION_QUOTA_EXHAUSTED' }),
    );
    // Explicitly clearing/rebinding is different from a read error.
    await recordCodexProviderStatus(status(0, null));
    await restartPool();
    expect((await getCodexProviderStatus()).quota).toBeNull();
    await recordCodexProviderStatus(
      status(-1000, { ...quota, checkedAt: at(1000) }),
    );
    expect((await getCodexProviderStatus()).quota).toBeNull();
    const changed = {
      ...quota,
      accountFingerprint: accountB,
      checkedAt: at(2000),
    };
    await recordCodexProviderStatus(status(1000, changed));
    await restartPool();
    expect((await getCodexProviderStatus()).quota).toEqual(changed);
  });

  it('preserves subscription unknown tokens after restart instead of treating N/A as complete usage', async () => {
    const unknownDecision = { ...decision, id: randomUUID(), attempt: 3 };
    await recordRouteDecision(unknownDecision, fixture.db);
    await freezeRouteSubscriptionSnapshot(
      proofInput(unknownDecision.id),
      fixture.db,
    );
    await completeRouteDecision(
      {
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        outcome: {
          decisionId: unknownDecision.id,
          status: 'failed',
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 0,
          costCents: null,
          usageComplete: false,
          cacheUsageKnown: false,
          errorCode: 'synthetic_usage_unknown',
          completedAt: new Date().toISOString(),
        },
      },
      fixture.db,
    );
    const cold = await restartPool();
    const quota = await getOrganizationModelQuota(fixture.organizationId, cold);
    expect(quota).toMatchObject({
      subscriptionRuns: 2,
      unknownCostRuns: 1,
      usedTokens: 51,
      usageComplete: false,
      cacheUsageKnown: false,
    });
    expect(() => assertQuotaAvailable(quota, 'subscription')).not.toThrow();
    expect(await ledgerHistory()).toEqual(history);
    const [counts] = await cold`select
      (select count(*)::int from allrice_route_decisions) as decisions,
      (select count(*)::int from allrice_model_usage_ledger) as usage,
      (select count(*)::int from allrice_assistant_price_snapshots) as prices,
      (select count(*)::int from allrice_assistant_cost_receipts) as receipts`;
    expect(counts).toEqual({ decisions: 3, usage: 3, prices: 0, receipts: 0 });
  });
});
