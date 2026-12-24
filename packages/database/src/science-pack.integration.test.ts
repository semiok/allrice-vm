import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
  MATERIALS_SCIENCE_PACK_VERSION,
} from '@allrice/contracts';
import * as database from './core/client.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { DataAccessError } from './data.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from './employees/employee-config.ts';
import { createEmployeeInstance } from './employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from './identity.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { readEmployeeMaterialsSciencePackState } from './science-citation-gate.ts';
import {
  SciencePackError,
  listAdminOrganizationIndustryPacks,
  listMeIndustryPacks,
  setMeIndustryPackEmployees,
  setOrganizationIndustryPack,
} from './science-pack.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  'Actual Total Time'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
};

type ExplainSummary = {
  executionTimeMs: number;
  sharedBlocks: number;
  indexes: string[];
  seqScanTables: string[];
  sortNodes: number;
};

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const result: PlanNode[] = [root];
  for (const child of root.Plans ?? []) result.push(...collectPlanNodes(child));
  return result;
}

function summarizeExplain(json: unknown): ExplainSummary {
  const rows = json as [{ Plan: PlanNode; 'Execution Time': number }];
  const plan = rows[0]!.Plan;
  const nodes = collectPlanNodes(plan);
  const indexes = [
    ...new Set(
      nodes
        .map((n) => n['Index Name'])
        .filter((name): name is string => typeof name === 'string'),
    ),
  ];
  const seqScanTables = [
    ...new Set(
      nodes
        .filter((n) => n['Node Type'] === 'Seq Scan')
        .map((n) => n['Relation Name'])
        .filter((name): name is string => typeof name === 'string'),
    ),
  ];
  const sortNodes = nodes.filter((n) => n['Node Type'] === 'Sort').length;
  return {
    executionTimeMs: rows[0]!['Execution Time'],
    sharedBlocks:
      (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
    indexes,
    seqScanTables,
    sortNodes,
  };
}

/**
 * Wraps a postgres.Sql instance to count every tagged-template SQL execution
 * inside `db.begin(...)` transactions and top-level calls for D1 O(1) SQL proofs.
 */
function createCountingDatabase(db: ReturnType<typeof database.getDatabase>) {
  let count = 0;

  function wrapSql<T extends object>(target: T): T {
    return new Proxy(target, {
      apply(fn, thisArg, argArray) {
        if (Array.isArray(argArray[0]) && 'raw' in argArray[0]) {
          count += 1;
        }
        return Reflect.apply(
          fn as (...args: unknown[]) => unknown,
          thisArg,
          argArray,
        );
      },
      get(obj, prop, receiver) {
        if (prop === 'begin') {
          return (...args: unknown[]) => {
            const cbIndex = typeof args[0] === 'function' ? 0 : 1;
            const cb = args[cbIndex] as (
              tx: postgres.TransactionSql,
            ) => Promise<unknown>;
            const wrappedArgs = [...args];
            wrappedArgs[cbIndex] = (tx: postgres.TransactionSql) =>
              cb(wrapSql(tx));
            return (
              obj as unknown as {
                begin: (...a: unknown[]) => Promise<unknown>;
              }
            ).begin(...wrappedArgs);
          };
        }
        const value = Reflect.get(obj, prop, receiver);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
  }

  return {
    db: wrapSql(db),
    reset() {
      count = 0;
    },
    getCount() {
      return count;
    },
  };
}

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite('4.2.5 science industry pack PostgreSQL integration (0281)', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  async function createPrincipal(
    displayName: string,
    role: 'admin' | 'member',
    options?: { platformOrg?: boolean },
  ) {
    const slug = `sci-${randomUUID().slice(0, 8)}`;
    const principal = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: slug,
        organizationName: displayName,
        workspaceSlug: 'default',
        workspaceName: 'Default Workspace',
        email: `${slug}@example.test`,
        displayName,
        role,
      },
      fixture.db,
    );
    if (options?.platformOrg) {
      await fixture.db`
        update allrice_organizations
        set slug = 'allrice-platform'
        where id = ${principal.organizationId}`;
    }
    const login = await createSession(principal.user.id);
    const context = await authenticateSession(login.token, {
      organizationId: principal.organizationId,
      workspaceId: principal.workspaceId,
    });
    if (!context) throw new Error('Failed to authenticate fixture session');
    return { ...principal, login, context };
  }

  async function seedActiveEmployees(
    scope: {
      organizationId: string;
      workspaceId: string;
      ownerId: string;
    },
    count: number,
    prefix: string,
  ): Promise<string[]> {
    const ids: string[] = [];
    const { db } = fixture;
    for (let i = 0; i < count; i += 1) {
      const employeeId = randomUUID();
      const versionId = randomUUID();
      const assignmentId = randomUUID();
      const name = `${prefix}-${i + 1}`;
      const manifest = employeeManifest({
        key: `${prefix.toLowerCase()}-${i + 1}-${randomUUID().slice(0, 6)}`,
        name,
        description: `${name} fixture`,
        role: 'Materials science researcher',
      });
      await db`
        insert into allrice_employees
          (id, organization_id, workspace_id, employee_key, name)
        values
          (${employeeId}, ${scope.organizationId}, ${scope.workspaceId}, ${manifest.key}, ${manifest.name})`;
      await db`
        insert into allrice_employee_versions
          (id, organization_id, workspace_id, employee_id, version, name, model, system_prompt,
           capabilities, description, manifest, provider_snapshot, skill_version_ids, config_checksum)
        values
          (${versionId}, ${scope.organizationId}, ${scope.workspaceId}, ${employeeId}, 1,
           ${manifest.name}, ${manifest.provider.model}, ${manifest.systemPrompt},
           ${db.json(manifest.capabilities)}, ${manifest.description}, ${db.json(manifest)},
           ${db.json(manifest.provider)}, '[]', ${employeeManifestChecksum(manifest)})`;
      await db`
        insert into allrice_employee_assignments
          (id, organization_id, workspace_id, employee_id, employee_version_id, user_id, active, is_default)
        values
          (${assignmentId}, ${scope.organizationId}, ${scope.workspaceId}, ${employeeId}, ${versionId}, ${scope.ownerId}, true, false)`;
      await db`
        insert into allrice_employee_instances
          (id, organization_id, workspace_id, owner_id, assignment_id, kind, creation_version_id, profile)
        values
          (${assignmentId}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId}, ${assignmentId}, 'general', ${versionId}, ${db.json({ name })})`;
      ids.push(assignmentId);
    }
    return ids.sort();
  }

  let platformAdmin: Awaited<ReturnType<typeof createPrincipal>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    platformAdmin = await createPrincipal('Platform Admin', 'admin', {
      platformOrg: true,
    });
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmin.user.email);
  }, 120_000);

  afterAll(async () => {
    try {
      await fixture?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('applies 0281 idempotently, enforces blocked-receipt CHECK invariant, and emits authority NOTIFY on commit', async () => {
    const migrationPath = fileURLToPath(
      new URL(
        '../migrations/0281_industry_packs_and_science_review.sql',
        import.meta.url,
      ),
    );
    const sqlText = await readFile(migrationPath, 'utf8');

    // Re-running migration 0281 must succeed idempotently.
    await fixture.db.unsafe(sqlText);

    const tables = await fixture.db<{ tablename: string }[]>`
      select tablename
      from pg_tables
      where schemaname = current_schema()
        and tablename in (
          'allrice_organization_industry_packs',
          'allrice_science_delivery_receipts',
          'allrice_science_gate_overrides'
        )
      order by tablename`;
    expect(tables.map((row) => row.tablename)).toEqual([
      'allrice_organization_industry_packs',
      'allrice_science_delivery_receipts',
      'allrice_science_gate_overrides',
    ]);

    const indexes = await fixture.db<{ indexname: string }[]>`
      select indexname
      from pg_indexes
      where schemaname = current_schema()
        and indexname in (
          'allrice_employee_module_bindings_org_revoked_idx',
          'allrice_science_receipts_deliverable_idx',
          'allrice_science_receipts_thread_recent_idx'
        )
      order by indexname`;
    expect(indexes.map((row) => row.indexname)).toEqual([
      'allrice_employee_module_bindings_org_revoked_idx',
      'allrice_science_receipts_deliverable_idx',
      'allrice_science_receipts_thread_recent_idx',
    ]);

    // Verify pg_notify trigger fires on commit of allrice_organization_industry_packs.
    const tenant = await createPrincipal('Notify Tenant', 'member');
    const notifications: { table?: string; organizationId?: string }[] = [];
    const listener = await fixture.db.listen(
      'allrice_d_entry_authority',
      (payload) => {
        try {
          notifications.push(
            JSON.parse(payload) as {
              table?: string;
              organizationId?: string;
            },
          );
        } catch {
          // Ignore non-JSON test payloads.
        }
      },
    );
    try {
      await setOrganizationIndustryPack(
        platformAdmin.context,
        tenant.organizationId,
        {
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled: true,
          memoryTierMiB: 4096,
          expectedRevision: 0,
          reason: 'Verify authority commit notification',
        },
        undefined,
        fixture.db,
      );
      await vi.waitFor(
        () => {
          expect(
            notifications.some(
              (item) =>
                item.table === 'allrice_organization_industry_packs' &&
                item.organizationId === tenant.organizationId,
            ),
          ).toBe(true);
        },
        { timeout: 3_000, interval: 20 },
      );
    } finally {
      await listener.unlisten();
    }

    // Verify blocked citation_verdict CHECK constraint rejects non-null deliverable_version_id.
    const [checkEmpId] = await seedActiveEmployees(
      {
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        ownerId: tenant.user.id,
      },
      1,
      'CheckReceiptEmp',
    );
    const [checkAssign] = await fixture.db<
      { employee_version_id: string }[]
    >`select employee_version_id from allrice_employee_assignments where id = ${checkEmpId!}`;
    const runId = randomUUID();
    const threadId = randomUUID();
    const objectId = randomUUID();
    const deliverableId = randomUUID();
    const seriesId = randomUUID();
    await fixture.db`
      insert into allrice_chat_sessions
        (id, organization_id, workspace_id, owner_id, title, visibility,
         employee_assignment_id, employee_version_id, employee_instance_id)
      values
        (${threadId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
         'Science Check Thread', 'private',
         ${checkEmpId!}, ${checkAssign!.employee_version_id}, ${checkEmpId!})`;
    await fixture.db`
      insert into allrice_runs (id, organization_id, workspace_id, owner_id, state)
      values (${runId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id}, 'succeeded')`;
    await fixture.db`
      insert into allrice_storage_objects
        (id, organization_id, workspace_id, owner_id, object_key, category, media_type, size_bytes, checksum, state)
      values
        (${objectId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
         ${`sci/${objectId}.md`}, 'artifacts', 'text/markdown', 128, ${`sha256:${'a'.repeat(64)}`}, 'ready')`;
    await fixture.db`
      insert into allrice_deliverable_versions
        (id, organization_id, workspace_id, owner_id, object_id, series_id, version, session_id, file_name, format)
      values
        (${deliverableId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
         ${objectId}, ${seriesId}, 1, ${threadId}, 'report.md', 'markdown')`;

    const digest = `sha256:${'b'.repeat(64)}`;
    await expect(
      fixture.db`
        insert into allrice_science_delivery_receipts (
          id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
          pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
          output_tree_digest, deliverable_version_id, citation_verdict
        )
        values (
          ${randomUUID()}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
          ${threadId}, ${runId}, 'req-blocked-invalid',
          ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
          'research-report-delivery', ${digest}, ${digest}, ${digest},
          ${deliverableId}, 'blocked'
        )`,
    ).rejects.toMatchObject({ code: '23514' });

    // Blocked receipt with NULL deliverable_version_id succeeds, and gate_overrides rejects overriding it.
    const blockedReceiptId = randomUUID();
    await fixture.db`
      insert into allrice_science_delivery_receipts (
        id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
        pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
        output_tree_digest, deliverable_version_id, citation_verdict
      )
      values (
        ${blockedReceiptId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
        ${threadId}, ${runId}, 'req-blocked-valid',
        ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
        'research-report-delivery', ${digest}, ${digest}, ${digest},
        null, 'blocked'
      )`;

    // DB-level composite FK guarantees blocked receipts can never be overridden.
    await expect(
      fixture.db`
        insert into allrice_science_gate_overrides (
          id, organization_id, workspace_id, receipt_id, candidate_digest,
          actor_id, warning_ids, reason
        )
        values (
          ${randomUUID()}, ${tenant.organizationId}, ${tenant.workspaceId},
          ${blockedReceiptId}, ${digest}, ${tenant.user.id},
          ${fixture.db.json(['W-1'])}, 'Attempting to override blocked receipt'
        )`,
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('hides the retained industry policy and rejects both write surfaces after installation removal', async () => {
    const tenant = await createPrincipal('Retained Industry Tenant', 'member');
    const policy = {
      packId: MATERIALS_SCIENCE_PACK_ID,
      enabled: true,
      memoryTierMiB: 4096,
      expectedRevision: 0,
      reason: 'Fixture industry installation',
    };
    const installed = await setOrganizationIndustryPack(
      platformAdmin.context,
      tenant.organizationId,
      policy,
      undefined,
      fixture.db,
    );
    const originalProfile = process.env.ALLRICE_DEPLOYMENT_PROFILE;
    const originalCapabilities = process.env.ALLRICE_INSTALLATION_CAPABILITIES;
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', '');
    try {
      expect(
        (
          await listAdminOrganizationIndustryPacks(
            platformAdmin.context,
            tenant.organizationId,
            undefined,
            fixture.db,
          )
        ).packs,
      ).toEqual([]);
      expect(
        (
          await listMeIndustryPacks(
            tenant.context,
            tenant.workspaceId,
            undefined,
            fixture.db,
          )
        ).packs,
      ).toEqual([]);
      await expect(
        setOrganizationIndustryPack(
          platformAdmin.context,
          tenant.organizationId,
          {
            ...policy,
            expectedRevision: installed.pack.revision,
            enabled: false,
          },
          undefined,
          fixture.db,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [randomUUID()],
            enabled: false,
          },
          fixture.db,
        ),
      ).rejects.toMatchObject({ code: 'pack_not_enabled' });
      expect(
        await fixture.db`select revision,enabled from allrice_organization_industry_packs
        where organization_id=${tenant.organizationId}`,
      ).toEqual([{ enabled: true, revision: installed.pack.revision }]);
    } finally {
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', originalProfile);
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', originalCapabilities);
    }
  });

  it('enforces admin lifecycle, audit log, platform-org isolation, opt-out inheritance, and newly created employee inheritance', async () => {
    const tenantA = await createPrincipal('Tenant Alpha Lab', 'member');
    const tenantB = await createPrincipal('Tenant Beta Lab', 'member');

    // Non-admin rejected from admin endpoints.
    await expect(
      listAdminOrganizationIndustryPacks(
        tenantA.context,
        tenantA.organizationId,
        undefined,
        fixture.db,
      ),
    ).rejects.toThrow(DataAccessError);

    // Control plane org 'allrice-platform' rejected with not_found.
    await expect(
      listAdminOrganizationIndustryPacks(
        platformAdmin.context,
        platformAdmin.organizationId,
        undefined,
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      setOrganizationIndustryPack(
        platformAdmin.context,
        platformAdmin.organizationId,
        {
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled: true,
          memoryTierMiB: 4096,
          expectedRevision: 0,
          reason: 'Attempt on control plane org',
        },
        undefined,
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Seed two existing employees before enabling pack.
    const existingIds = await seedActiveEmployees(
      {
        organizationId: tenantA.organizationId,
        workspaceId: tenantA.workspaceId,
        ownerId: tenantA.user.id,
      },
      2,
      'ExistingSci',
    );
    const tenantBIds = await seedActiveEmployees(
      {
        organizationId: tenantB.organizationId,
        workspaceId: tenantB.workspaceId,
        ownerId: tenantB.user.id,
      },
      1,
      'OtherTenantSci',
    );

    // Before enabling: member sees empty packs and cannot opt out.
    const beforeMe = await listMeIndustryPacks(
      tenantA.context,
      tenantA.workspaceId,
      undefined,
      fixture.db,
    );
    expect(beforeMe.packs).toEqual([]);
    await expect(
      setMeIndustryPackEmployees(
        tenantA.context,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: tenantA.workspaceId,
          employeeIds: [existingIds[0]!],
          enabled: false,
        },
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'pack_not_enabled' });

    // Admin initial state shows disabled with revision 0 and pending_host_probe.
    const initialAdmin = await listAdminOrganizationIndustryPacks(
      platformAdmin.context,
      tenantA.organizationId,
      undefined,
      fixture.db,
    );
    expect(initialAdmin.packs).toHaveLength(1);
    expect(initialAdmin.packs[0]).toMatchObject({
      packId: MATERIALS_SCIENCE_PACK_ID,
      enabled: false,
      revision: 0,
      memoryTierMiB: 4096,
      volumeHealth: 'pending_host_probe',
      releaseDigest: MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
      employeeSummary: {
        totalEmployees: 2,
        enabledEmployees: 0,
        optedOutEmployees: 0,
      },
    });

    // Enable pack at company level.
    const enabledResult = await setOrganizationIndustryPack(
      platformAdmin.context,
      tenantA.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for Alpha Lab',
      },
      undefined,
      fixture.db,
    );
    expect(enabledResult.changed).toBe(true);
    expect(enabledResult.pack).toMatchObject({
      enabled: true,
      revision: 1,
      memoryTierMiB: 4096,
      employeeSummary: {
        totalEmployees: 2,
        enabledEmployees: 2,
        optedOutEmployees: 0,
      },
    });

    // Audit event recorded with before/after diff.
    const auditRows = await fixture.db<
      { action: string; reason: string; metadata: Record<string, unknown> }[]
    >`
      select action, reason, metadata
      from allrice_audit_events
      where organization_id = ${tenantA.organizationId}
        and action = 'tenant.industry_pack.updated'`;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.reason).toBe(
      'Enable materials science pack for Alpha Lab',
    );

    // Stale expectedRevision fails cleanly with revision_conflict.
    await expect(
      setOrganizationIndustryPack(
        platformAdmin.context,
        tenantA.organizationId,
        {
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled: false,
          expectedRevision: 0,
          reason: 'Stale revision attempt',
        },
        undefined,
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'revision_conflict' });

    // No-op update does not increment revision or emit duplicate audit event.
    const noOpResult = await setOrganizationIndustryPack(
      platformAdmin.context,
      tenantA.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 1,
        reason: 'No-op save test',
      },
      undefined,
      fixture.db,
    );
    expect(noOpResult.changed).toBe(false);
    expect(noOpResult.pack.revision).toBe(1);

    // Cross-tenant isolation: Tenant B still has zero packs.
    const tenantBMe = await listMeIndustryPacks(
      tenantB.context,
      tenantB.workspaceId,
      undefined,
      fixture.db,
    );
    expect(tenantBMe.packs).toEqual([]);

    // Tenant A cannot mutate Tenant B's employee instance.
    await expect(
      setMeIndustryPackEmployees(
        tenantA.context,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: tenantA.workspaceId,
          employeeIds: [tenantBIds[0]!],
          enabled: false,
        },
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'employee_not_found' });

    // All existing employees automatically inherit enabled (0 binding rows needed).
    const afterEnableMe = await listMeIndustryPacks(
      tenantA.context,
      tenantA.workspaceId,
      undefined,
      fixture.db,
    );
    expect(afterEnableMe.packs).toHaveLength(1);
    expect(afterEnableMe.packs[0]!.employees).toHaveLength(2);
    expect(
      afterEnableMe.packs[0]!.employees.every(
        (emp) => emp.enabled && !emp.optedOut && emp.bindingRevision === null,
      ),
    ).toBe(true);

    // Newly created employee AFTER pack enablement inherits enabled automatically!
    await fixture.db`
      delete from allrice_settings
      where scope_type = 'system' and key = ${dEntryReleasePolicyKey}`;
    await fixture.db`
      insert into allrice_settings (scope_type, key, value)
      values (
        'system',
        ${dEntryReleasePolicyKey},
        ${fixture.db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [
            {
              organizationId: tenantA.organizationId,
              personId: tenantA.user.id,
            },
          ],
        })}
      )`;
    const createdEmployee = await createEmployeeInstance(tenantA.context, {
      expectedOwnerId: tenantA.user.id,
      workspaceId: tenantA.workspaceId,
      requestId: randomUUID(),
      profile: { name: 'New DFT Researcher' },
    });
    const afterCreateMe = await listMeIndustryPacks(
      tenantA.context,
      tenantA.workspaceId,
      undefined,
      fixture.db,
    );
    const createdState = afterCreateMe.packs[0]!.employees.find(
      (emp) => emp.instanceId === createdEmployee.id,
    );
    expect(createdState).toEqual({
      instanceId: createdEmployee.id,
      enabled: true,
      optedOut: false,
      bindingRevision: null,
      revokedAt: null,
    });

    // Opt out single employee (existingIds[0]): only that employee becomes optedOut.
    const optOutResult = await setMeIndustryPackEmployees(
      tenantA.context,
      MATERIALS_SCIENCE_PACK_ID,
      {
        workspaceId: tenantA.workspaceId,
        employeeIds: [existingIds[0]!],
        enabled: false,
      },
      fixture.db,
    );
    const optedOutRow = optOutResult.employees.find(
      (emp) => emp.instanceId === existingIds[0],
    );
    const stillEnabledRow = optOutResult.employees.find(
      (emp) => emp.instanceId === existingIds[1],
    );
    expect(optedOutRow).toMatchObject({
      instanceId: existingIds[0],
      enabled: false,
      optedOut: true,
      bindingRevision: 1,
    });
    expect(optedOutRow?.revokedAt).toBeTruthy();
    expect(stillEnabledRow).toMatchObject({
      instanceId: existingIds[1],
      enabled: true,
      optedOut: false,
    });

    // Admin summary immediately reflects 3 total / 2 enabled / 1 opted out.
    const adminAfterOptOut = await listAdminOrganizationIndustryPacks(
      platformAdmin.context,
      tenantA.organizationId,
      undefined,
      fixture.db,
    );
    expect(adminAfterOptOut.packs[0]!.employeeSummary).toEqual({
      totalEmployees: 3,
      enabledEmployees: 2,
      optedOutEmployees: 1,
    });

    // Restore opted-out employee.
    const restoreResult = await setMeIndustryPackEmployees(
      tenantA.context,
      MATERIALS_SCIENCE_PACK_ID,
      {
        workspaceId: tenantA.workspaceId,
        employeeIds: [existingIds[0]!],
        enabled: true,
      },
      fixture.db,
    );
    expect(
      restoreResult.employees.find((emp) => emp.instanceId === existingIds[0]),
    ).toMatchObject({
      instanceId: existingIds[0],
      enabled: true,
      optedOut: false,
      bindingRevision: 2,
      revokedAt: null,
    });

    // Disable at company level -> member sees empty list immediately.
    const disabledResult = await setOrganizationIndustryPack(
      platformAdmin.context,
      tenantA.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: false,
        memoryTierMiB: 8192,
        expectedRevision: 1,
        reason: 'Pause pack for quarterly audit',
      },
      undefined,
      fixture.db,
    );
    expect(disabledResult.pack).toMatchObject({
      enabled: false,
      memoryTierMiB: 8192,
      revision: 2,
      employeeSummary: {
        totalEmployees: 3,
        enabledEmployees: 0,
        optedOutEmployees: 0,
      },
    });
    const afterDisableMe = await listMeIndustryPacks(
      tenantA.context,
      tenantA.workspaceId,
      undefined,
      fixture.db,
    );
    expect(afterDisableMe.packs).toEqual([]);
  });

  it('maintains strictly O(1) SQL statement counts across 0 / 1 / 8 / 50 active employees (D1)', async () => {
    const tenant = await createPrincipal('Scale O1 Tenant', 'member');
    await setOrganizationIndustryPack(
      platformAdmin.context,
      tenant.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable pack for O(1) SQL verification',
      },
      undefined,
      fixture.db,
    );

    const counter = createCountingDatabase(fixture.db);
    const scales = [0, 1, 8, 50] as const;
    const allEmployeeIds: string[] = [];
    const results: Record<
      number,
      {
        listMeSql: number;
        listAdminSql: number;
        optOutAllSql: number;
        restoreAllSql: number;
      }
    > = {};

    for (const targetCount of scales) {
      const delta = targetCount - allEmployeeIds.length;
      if (delta > 0) {
        const added = await seedActiveEmployees(
          {
            organizationId: tenant.organizationId,
            workspaceId: tenant.workspaceId,
            ownerId: tenant.user.id,
          },
          delta,
          `Scale${targetCount}`,
        );
        allEmployeeIds.push(...added);
      }

      counter.reset();
      const meResponse = await listMeIndustryPacks(
        tenant.context,
        tenant.workspaceId,
        undefined,
        counter.db,
      );
      const listMeSql = counter.getCount();
      expect(meResponse.packs[0]!.employees).toHaveLength(targetCount);

      counter.reset();
      const adminResponse = await listAdminOrganizationIndustryPacks(
        platformAdmin.context,
        tenant.organizationId,
        undefined,
        counter.db,
      );
      const listAdminSql = counter.getCount();
      expect(adminResponse.packs[0]!.employeeSummary.totalEmployees).toBe(
        targetCount,
      );

      let optOutAllSql = 0;
      let restoreAllSql = 0;
      if (targetCount > 0) {
        counter.reset();
        const optOutRes = await setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: allEmployeeIds,
            enabled: false,
          },
          counter.db,
        );
        optOutAllSql = counter.getCount();
        expect(optOutRes.employees.filter((emp) => emp.optedOut).length).toBe(
          targetCount,
        );

        counter.reset();
        const restoreRes = await setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: allEmployeeIds,
            enabled: true,
          },
          counter.db,
        );
        restoreAllSql = counter.getCount();
        expect(restoreRes.employees.filter((emp) => emp.enabled).length).toBe(
          targetCount,
        );
      }

      results[targetCount] = {
        listMeSql,
        listAdminSql,
        optOutAllSql,
        restoreAllSql,
      };
    }

    // Strict O(1) invariant: SQL statement counts do NOT grow with employee count (0 / 1 / 8 / 50).
    expect(results[0]!.listMeSql).toBe(results[1]!.listMeSql);
    expect(results[1]!.listMeSql).toBe(results[8]!.listMeSql);
    expect(results[8]!.listMeSql).toBe(results[50]!.listMeSql);

    expect(results[0]!.listAdminSql).toBe(results[1]!.listAdminSql);
    expect(results[1]!.listAdminSql).toBe(results[8]!.listAdminSql);
    expect(results[8]!.listAdminSql).toBe(results[50]!.listAdminSql);

    expect(results[1]!.optOutAllSql).toBe(results[8]!.optOutAllSql);
    expect(results[8]!.optOutAllSql).toBe(results[50]!.optOutAllSql);

    expect(results[1]!.restoreAllSql).toBe(results[8]!.restoreAllSql);
    expect(results[8]!.restoreAllSql).toBe(results[50]!.restoreAllSql);
  });

  it('orders an inherited skill disclosure before the first opt-out or organization disable', async () => {
    const { db } = fixture;
    const tenant = await createPrincipal('Skill reader tenant', 'member');
    const { organizationId, workspaceId, user } = tenant;
    const scope = { organizationId, workspaceId, ownerId: user.id };
    const [optOut, orgDisable] = await seedActiveEmployees(
      scope,
      2,
      'SkillReader',
    );
    const setOrg = (enabled: boolean, expectedRevision: number) =>
      setOrganizationIndustryPack(
        platformAdmin.context,
        organizationId,
        {
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled,
          memoryTierMiB: 4096,
          expectedRevision,
          reason: 'Verify the order of skill disclosure and withdrawal',
        },
        undefined,
        db,
      );
    await setOrg(true, 0);
    const disclosure = vi.fn();
    for (const [employeeInstanceId, withdraw] of [
      [
        optOut!,
        () =>
          setMeIndustryPackEmployees(
            tenant.context,
            MATERIALS_SCIENCE_PACK_ID,
            {
              workspaceId,
              employeeIds: [optOut!],
              enabled: false,
            },
            db,
          ),
      ],
      [orgDisable!, () => setOrg(false, 1)],
    ] as const) {
      const current = { ...scope, employeeInstanceId };
      let release!: () => void;
      let ready!: (pid: number) => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const locked = new Promise<number>((resolve) => {
        ready = resolve;
      });
      const reader = db.begin(async (tx) => {
        expect(
          await readEmployeeMaterialsSciencePackState(current, tx, 'nowait'),
        ).toMatchObject({ enabled: true });
        const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() pid`;
        ready(row!.pid);
        await hold;
        disclosure();
      });
      const pid = await Promise.race([locked, reader.then(() => -1)]);
      const writer = withdraw();
      void writer.catch(() => {});
      try {
        await vi.waitFor(
          async () => {
            const [row] = await db`select 1 from pg_stat_activity
            where ${pid}=any(pg_blocking_pids(pid))`;
            expect(row).toBeDefined();
          },
          { timeout: 400, interval: 5 },
        );
      } finally {
        release();
        await Promise.all([reader, writer]);
      }
      // A second synchronous disclosure would use the same admission test.
      const revoked = await db.begin((tx) =>
        readEmployeeMaterialsSciencePackState(current, tx, 'nowait'),
      );
      if (revoked.enabled) disclosure();
      expect(revoked).toEqual({ enabled: false });
    }
    expect(disclosure).toHaveBeenCalledTimes(2);
  });

  it('serializes opposite-order batches, first-time opt-out races, and admin disable vs member opt-out deterministically with pg_blocking_pids (D4)', async () => {
    const tenant = await createPrincipal('Concurrency Tenant', 'member');
    await setOrganizationIndustryPack(
      platformAdmin.context,
      tenant.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable pack for PG write-gate concurrency verification',
      },
      undefined,
      fixture.db,
    );

    const [e1, e2, eRace] = await seedActiveEmployees(
      {
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        ownerId: tenant.user.id,
      },
      3,
      'ConcEmp',
    );
    expect(e1! < e2!).toBe(true);

    // Pre-create binding rows on e1 and e2 (restored active) so both locks contend on existing rows.
    await setMeIndustryPackEmployees(
      tenant.context,
      MATERIALS_SCIENCE_PACK_ID,
      {
        workspaceId: tenant.workspaceId,
        employeeIds: [e1!, e2!],
        enabled: false,
      },
      fixture.db,
    );
    await setMeIndustryPackEmployees(
      tenant.context,
      MATERIALS_SCIENCE_PACK_ID,
      {
        workspaceId: tenant.workspaceId,
        employeeIds: [e1!, e2!],
        enabled: true,
      },
      fixture.db,
    );

    // 1) Opposite-order batch opt-out ([e1, e2] vs [e2, e1]) blocked on holder's lock on e1:
    // proves BOTH transactions acquire e1 first (sorted lock order), 0 deadlock (40P01), 0 23505.
    {
      let notifyLocked!: (pid: number) => void;
      let releaseHolder!: () => void;
      const locked = new Promise<number>((resolve) => {
        notifyLocked = resolve;
      });
      const holdGate = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      const holderTx = fixture.db.begin(async (tx) => {
        const [pidRow] = await tx<{ pid: number }[]>`
          select pg_backend_pid() as pid`;
        await tx`
          select instance_id
          from allrice_employee_module_bindings
          where organization_id = ${tenant.organizationId}
            and workspace_id = ${tenant.workspaceId}
            and owner_id = ${tenant.user.id}
            and instance_id = ${e1!}
            and module_id = ${MATERIALS_SCIENCE_PACK_ID}
          for update`;
        notifyLocked(pidRow!.pid);
        await holdGate;
      });

      const holderPid = await locked;
      const batchA = setMeIndustryPackEmployees(
        tenant.context,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: tenant.workspaceId,
          employeeIds: [e1!, e2!],
          enabled: false,
        },
        fixture.db,
      );
      const batchB = setMeIndustryPackEmployees(
        tenant.context,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: tenant.workspaceId,
          employeeIds: [e2!, e1!],
          enabled: false,
        },
        fixture.db,
      );

      try {
        // In PostgreSQL row-level locking, the first waiter on e1 blocks on holderPid's
        // transaction lock while the second waiter blocks on the first waiter's tuple lock.
        // Walking pg_blocking_pids transitively from holderPid deterministically confirms
        // BOTH opposite-order batches are queued on e1 in canonical sorted order.
        await vi.waitFor(
          async () => {
            const rows = await fixture.db<
              { pid: number; blockers: number[] }[]
            >`
              select pid, pg_blocking_pids(pid) as blockers
              from pg_stat_activity
              where coalesce(array_length(pg_blocking_pids(pid), 1), 0) > 0`;
            const blocked = new Set<number>([holderPid]);
            let changed = true;
            while (changed) {
              changed = false;
              for (const row of rows) {
                if (
                  !blocked.has(row.pid) &&
                  row.blockers.some((b) => blocked.has(b))
                ) {
                  blocked.add(row.pid);
                  changed = true;
                }
              }
            }
            // holderPid itself plus at least 2 waiting batch transactions.
            expect(blocked.size - 1).toBeGreaterThanOrEqual(2);
          },
          { timeout: 400, interval: 5 },
        );
      } finally {
        releaseHolder();
      }

      await holderTx;
      const [resA, resB] = await Promise.all([batchA, batchB]);
      expect(
        resA.employees
          .filter((emp) => emp.instanceId === e1 || emp.instanceId === e2)
          .every((emp) => emp.optedOut),
      ).toBe(true);
      expect(
        resB.employees
          .filter((emp) => emp.instanceId === e1 || emp.instanceId === e2)
          .every((emp) => emp.optedOut),
      ).toBe(true);
    }

    // 2) Concurrent first-time opt-out on 0-row employee (eRace):
    // targetless ON CONFLICT DO NOTHING + same-tx read-back produces 0 23505 and 1 revoked row.
    {
      const parallelFirstTime = await Promise.all([
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eRace!],
            enabled: false,
          },
          fixture.db,
        ),
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eRace!],
            enabled: false,
          },
          fixture.db,
        ),
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eRace!],
            enabled: false,
          },
          fixture.db,
        ),
      ]);
      for (const res of parallelFirstTime) {
        const row = res.employees.find((emp) => emp.instanceId === eRace);
        expect(row).toMatchObject({ enabled: false, optedOut: true });
      }
      const dbRows = await fixture.db<{ count: number }[]>`
        select count(*)::int as count
        from allrice_employee_module_bindings
        where organization_id = ${tenant.organizationId}
          and instance_id = ${eRace!}
          and module_id = ${MATERIALS_SCIENCE_PACK_ID}
          and revoked_at is not null`;
      expect(dbRows[0]?.count).toBe(1);
    }

    // 2b) Mixed concurrent enabled: false + enabled: true starting from 0 rows on a fresh employee:
    // proves zero false invalid_pack_state (409), zero 23505, and zero deadlock (BE-P1-1).
    {
      const [eMixed] = await seedActiveEmployees(
        {
          organizationId: tenant.organizationId,
          workspaceId: tenant.workspaceId,
          ownerId: tenant.user.id,
        },
        1,
        'MixedZeroRow',
      );
      const mixedResults = await Promise.all([
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eMixed!],
            enabled: false,
          },
          fixture.db,
        ),
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eMixed!],
            enabled: true,
          },
          fixture.db,
        ),
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eMixed!],
            enabled: false,
          },
          fixture.db,
        ),
        setMeIndustryPackEmployees(
          tenant.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: tenant.workspaceId,
            employeeIds: [eMixed!],
            enabled: true,
          },
          fixture.db,
        ),
      ]);
      expect(mixedResults).toHaveLength(4);
      const finalRows = await fixture.db<{ count: number }[]>`
        select count(*)::int as count
        from allrice_employee_module_bindings
        where organization_id = ${tenant.organizationId}
          and instance_id = ${eMixed!}
          and module_id = ${MATERIALS_SCIENCE_PACK_ID}`;
      expect(finalRows[0]?.count).toBe(1);
    }

    // 3) Admin org disable vs member opt-out:
    // proves top-down lock order (allrice_organization_industry_packs FOR UPDATE vs FOR SHARE),
    // deterministic blocking via pg_blocking_pids, and fail-closed pack_not_enabled after commit.
    {
      let notifyAdminLocked!: (pid: number) => void;
      let commitDisable!: () => void;
      const adminLocked = new Promise<number>((resolve) => {
        notifyAdminLocked = resolve;
      });
      const adminGate = new Promise<void>((resolve) => {
        commitDisable = resolve;
      });
      const adminTx = fixture.db.begin(async (tx) => {
        const [pidRow] = await tx<{ pid: number }[]>`
          select pg_backend_pid() as pid`;
        await tx`
          select organization_id
          from allrice_organization_industry_packs
          where organization_id = ${tenant.organizationId}
            and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
          for update`;
        notifyAdminLocked(pidRow!.pid);
        await adminGate;
        await tx`
          update allrice_organization_industry_packs
          set enabled = false, revision = revision + 1, updated_at = clock_timestamp()
          where organization_id = ${tenant.organizationId}
            and pack_id = ${MATERIALS_SCIENCE_PACK_ID}`;
      });

      const adminPid = await adminLocked;
      const memberWrite = setMeIndustryPackEmployees(
        tenant.context,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: tenant.workspaceId,
          employeeIds: [e1!],
          enabled: true,
        },
        fixture.db,
      );
      // Attach catch early so vitest never sees an unhandled rejection before expect().
      const settledMember = memberWrite.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      );

      try {
        await vi.waitFor(
          async () => {
            const waiters = await fixture.db<{ pid: number }[]>`
              select pid
              from pg_stat_activity
              where ${adminPid} = any(pg_blocking_pids(pid))`;
            expect(waiters.length).toBeGreaterThanOrEqual(1);
          },
          { timeout: 350, interval: 5 },
        );
      } finally {
        commitDisable();
      }

      await adminTx;
      const outcome = await settledMember;
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toBeInstanceOf(SciencePackError);
        expect((outcome.reason as SciencePackError).code).toBe(
          'pack_not_enabled',
        );
      }
    }

    // 4) Fail-fast lock_timeout='500ms' returns SQLSTATE 55P03 instead of hanging.
    {
      await setOrganizationIndustryPack(
        platformAdmin.context,
        tenant.organizationId,
        {
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled: true,
          expectedRevision: 2,
          reason: 'Re-enable pack for lock_timeout verification',
        },
        undefined,
        fixture.db,
      );
      let notifyLocked!: () => void;
      let releaseHolder!: () => void;
      const locked = new Promise<void>((resolve) => {
        notifyLocked = resolve;
      });
      const holdGate = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      const holderTx = fixture.db.begin(async (tx) => {
        await tx`
          select organization_id
          from allrice_organization_industry_packs
          where organization_id = ${tenant.organizationId}
            and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
          for update`;
        notifyLocked();
        await holdGate;
      });
      await locked;
      try {
        await expect(
          setMeIndustryPackEmployees(
            tenant.context,
            MATERIALS_SCIENCE_PACK_ID,
            {
              workspaceId: tenant.workspaceId,
              employeeIds: [e1!],
              enabled: true,
            },
            fixture.db,
          ),
        ).rejects.toMatchObject({ code: '55P03' });
      } finally {
        releaseHolder();
        await holderTx;
      }
    }
  });

  it('uses every 0281 index with zero Seq Scan and preserves PK probes on 2,000+ rows via EXPLAIN (ANALYZE, BUFFERS) (D4.7)', async () => {
    const { db } = fixture;
    const tenant = await createPrincipal('Explain Bench Tenant', 'member');
    const noiseTenant = await createPrincipal('Explain Noise Tenant', 'member');

    // Seed 2,500 employee instances + module bindings across noise & target tenants.
    const targetEmpIds = await seedActiveEmployees(
      {
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        ownerId: tenant.user.id,
      },
      12,
      'ExplainTarget',
    );

    const noiseManifest = employeeManifest({
      key: `explain-noise-${randomUUID().slice(0, 6)}`,
      name: 'ExplainNoise',
      description: 'Noise fixture',
      role: 'Researcher',
    });
    const noiseChecksum = employeeManifestChecksum(noiseManifest);

    // Bulk-generate 2,200 distinct noise employees, versions, assignments, instances, and bindings.
    await db`
      with generated as (
        select
          gen_random_uuid() as emp_id,
          gen_random_uuid() as ver_id,
          gen_random_uuid() as inst_id,
          gs
        from generate_series(1, 2200) as gs
      ),
      ins_emp as (
        insert into allrice_employees (id, organization_id, workspace_id, employee_key, name)
        select emp_id, ${noiseTenant.organizationId}, ${noiseTenant.workspaceId}, 'noise-' || gs::text || '-' || left(emp_id::text, 6), 'Noise ' || gs::text
        from generated
        returning id
      ),
      ins_ver as (
        insert into allrice_employee_versions
          (id, organization_id, workspace_id, employee_id, version, name, model, system_prompt,
           capabilities, description, manifest, provider_snapshot, skill_version_ids, config_checksum)
        select
          g.ver_id, ${noiseTenant.organizationId}, ${noiseTenant.workspaceId}, g.emp_id, 1,
          'Noise ' || g.gs::text, ${noiseManifest.provider.model}, ${noiseManifest.systemPrompt},
          ${db.json(noiseManifest.capabilities)}, ${noiseManifest.description}, ${db.json(noiseManifest)},
          ${db.json(noiseManifest.provider)}, '[]', ${noiseChecksum}
        from generated g
        join ins_emp e on e.id = g.emp_id
        returning id
      ),
      ins_assign as (
        insert into allrice_employee_assignments
          (id, organization_id, workspace_id, employee_id, employee_version_id, user_id, active, is_default)
        select g.inst_id, ${noiseTenant.organizationId}, ${noiseTenant.workspaceId}, g.emp_id, g.ver_id, ${noiseTenant.user.id}, true, false
        from generated g
        join ins_ver v on v.id = g.ver_id
        returning id, employee_version_id
      ),
      ins_inst as (
        insert into allrice_employee_instances
          (id, organization_id, workspace_id, owner_id, assignment_id, kind, creation_version_id, profile)
        select id, ${noiseTenant.organizationId}, ${noiseTenant.workspaceId}, ${noiseTenant.user.id}, id, 'general', employee_version_id, '{"name":"noise"}'::jsonb
        from ins_assign
        returning id
      )
      insert into allrice_employee_module_bindings
        (organization_id, workspace_id, owner_id, instance_id, module_id, contract_version,
         content_version, digest, revision, enabled_at, revoked_at)
      select
        ${noiseTenant.organizationId},
        ${noiseTenant.workspaceId},
        ${noiseTenant.user.id},
        i.id,
        case when row_number() over () % 4 = 0 then ${MATERIALS_SCIENCE_PACK_ID} else 'other.module' end,
        1,
        ${MATERIALS_SCIENCE_PACK_VERSION},
        ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST},
        1,
        clock_timestamp(),
        case when row_number() over () % 10 = 0 then clock_timestamp() else null end
      from ins_inst i`;

    // Insert bindings for target tenant (2 revoked, 10 active).
    await db`
      insert into allrice_employee_module_bindings
        (organization_id, workspace_id, owner_id, instance_id, module_id, contract_version,
         content_version, digest, revision, enabled_at, revoked_at)
      select
        ${tenant.organizationId},
        ${tenant.workspaceId},
        ${tenant.user.id},
        id,
        ${MATERIALS_SCIENCE_PACK_ID},
        1,
        ${MATERIALS_SCIENCE_PACK_VERSION},
        ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST},
        1,
        clock_timestamp(),
        case when ord <= 2 then clock_timestamp() else null end
      from unnest(${targetEmpIds}::uuid[]) with ordinality as t(id, ord)`;

    // Seed 2,400 receipts across target + noise runs/deliverables.
    const targetRunId = randomUUID();
    const targetThreadId = randomUUID();
    const targetObjId = randomUUID();
    const targetDeliverableId = randomUUID();
    const noiseRunId = randomUUID();
    const noiseThreadId = randomUUID();
    const targetSeriesId = randomUUID();
    const [targetAssign] = await db<{ employee_version_id: string }[]>`
      select employee_version_id from allrice_employee_assignments where id = ${targetEmpIds[0]!}`;
    const [noiseAssign] = await db<
      { id: string; employee_version_id: string }[]
    >`
      select id, employee_version_id
      from allrice_employee_assignments
      where organization_id = ${noiseTenant.organizationId}
      limit 1`;
    await db`
      insert into allrice_chat_sessions
        (id, organization_id, workspace_id, owner_id, title, visibility,
         employee_assignment_id, employee_version_id, employee_instance_id)
      values
        (${targetThreadId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
         'Explain Science Thread', 'private',
         ${targetEmpIds[0]!}, ${targetAssign!.employee_version_id}, ${targetEmpIds[0]!}),
        (${noiseThreadId}, ${noiseTenant.organizationId}, ${noiseTenant.workspaceId}, ${noiseTenant.user.id},
         'Explain Noise Thread', 'private',
         ${noiseAssign!.id}, ${noiseAssign!.employee_version_id}, ${noiseAssign!.id})`;
    await db`
      insert into allrice_runs (id, organization_id, workspace_id, owner_id, state)
      values
        (${targetRunId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id}, 'succeeded'),
        (${noiseRunId}, ${noiseTenant.organizationId}, ${noiseTenant.workspaceId}, ${noiseTenant.user.id}, 'succeeded')`;
    await db`
      insert into allrice_storage_objects
        (id, organization_id, workspace_id, owner_id, object_key, category, media_type, size_bytes, checksum, state)
      values
        (${targetObjId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
         ${`sci/${targetObjId}.md`}, 'artifacts', 'text/markdown', 256, ${`sha256:${'c'.repeat(64)}`}, 'ready')`;
    await db`
      insert into allrice_deliverable_versions
        (id, organization_id, workspace_id, owner_id, object_id, series_id, version, session_id, file_name, format)
      values
        (${targetDeliverableId}, ${tenant.organizationId}, ${tenant.workspaceId}, ${tenant.user.id},
         ${targetObjId}, ${targetSeriesId}, 1, ${targetThreadId}, 'paper.md', 'markdown')`;

    const digest = `sha256:${'d'.repeat(64)}`;
    await db`
      insert into allrice_science_delivery_receipts (
        id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
        pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
        output_tree_digest, deliverable_version_id, citation_verdict, created_at
      )
      select
        gen_random_uuid(),
        ${noiseTenant.organizationId},
        ${noiseTenant.workspaceId},
        ${noiseTenant.user.id},
        ${noiseThreadId},
        ${noiseRunId},
        'noise-' || gs::text,
        ${MATERIALS_SCIENCE_PACK_ID},
        ${MATERIALS_SCIENCE_PACK_VERSION},
        'research-computation-bundle',
        ${digest},
        ${digest},
        ${digest},
        null,
        'pass',
        clock_timestamp() - (gs || ' seconds')::interval
      from generate_series(1, 2400) as gs`;

    await db`
      insert into allrice_science_delivery_receipts (
        id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
        pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
        output_tree_digest, deliverable_version_id, citation_verdict, created_at
      )
      select
        gen_random_uuid(),
        ${tenant.organizationId},
        ${tenant.workspaceId},
        ${tenant.user.id},
        ${targetThreadId},
        ${targetRunId},
        'target-' || gs::text,
        ${MATERIALS_SCIENCE_PACK_ID},
        ${MATERIALS_SCIENCE_PACK_VERSION},
        'research-report-delivery',
        ${digest},
        ${digest},
        ${digest},
        case when gs = 1 then ${targetDeliverableId}::uuid else null end,
        'pass',
        clock_timestamp() - (gs || ' seconds')::interval
      from generate_series(1, 25) as gs`;

    await db`analyze allrice_employee_module_bindings`;
    await db`analyze allrice_science_delivery_receipts`;

    // Plan 1: Org revoked opt-out count uses allrice_employee_module_bindings_org_revoked_idx.
    const [revokedExplain] = await db<{ 'QUERY PLAN': unknown }[]>`
      explain (analyze, buffers, format json)
      select b.module_id, count(distinct b.instance_id)::int
      from allrice_employee_module_bindings b
      where b.organization_id = ${tenant.organizationId}
        and b.module_id = any(${[MATERIALS_SCIENCE_PACK_ID]}::text[])
        and b.revoked_at is not null
      group by b.module_id`;
    const revokedPlan = summarizeExplain(revokedExplain!['QUERY PLAN']);
    expect(revokedPlan.indexes).toContain(
      'allrice_employee_module_bindings_org_revoked_idx',
    );
    expect(revokedPlan.seqScanTables).not.toContain(
      'allrice_employee_module_bindings',
    );

    // Plan 2: Member PK lookup is NOT hijacked by the partial index.
    const [pkExplain] = await db<{ 'QUERY PLAN': unknown }[]>`
      explain (analyze, buffers, format json)
      select instance_id, revoked_at
      from allrice_employee_module_bindings
      where organization_id = ${tenant.organizationId}
        and workspace_id = ${tenant.workspaceId}
        and owner_id = ${tenant.user.id}
        and instance_id = any(${targetEmpIds.slice(0, 3)}::uuid[])
        and module_id = ${MATERIALS_SCIENCE_PACK_ID}
      order by instance_id`;
    const pkPlan = summarizeExplain(pkExplain!['QUERY PLAN']);
    expect(pkPlan.indexes).toContain('allrice_employee_module_bindings_pkey');
    expect(pkPlan.indexes).not.toContain(
      'allrice_employee_module_bindings_org_revoked_idx',
    );
    expect(pkPlan.seqScanTables).not.toContain(
      'allrice_employee_module_bindings',
    );

    // Plan 3: Deliverable receipt lookup hits allrice_science_receipts_deliverable_idx.
    const [deliverableExplain] = await db<{ 'QUERY PLAN': unknown }[]>`
      explain (analyze, buffers, format json)
      select id, citation_verdict
      from allrice_science_delivery_receipts
      where organization_id = ${tenant.organizationId}
        and workspace_id = ${tenant.workspaceId}
        and deliverable_version_id = ${targetDeliverableId}`;
    const deliverablePlan = summarizeExplain(deliverableExplain!['QUERY PLAN']);
    expect(deliverablePlan.indexes).toContain(
      'allrice_science_receipts_deliverable_idx',
    );
    expect(deliverablePlan.seqScanTables).not.toContain(
      'allrice_science_delivery_receipts',
    );

    // Plan 4: Recent thread receipts hit allrice_science_receipts_thread_recent_idx with 0 Sort.
    const [threadExplain] = await db<{ 'QUERY PLAN': unknown }[]>`
      explain (analyze, buffers, format json)
      select id, created_at, citation_verdict
      from allrice_science_delivery_receipts
      where organization_id = ${tenant.organizationId}
        and workspace_id = ${tenant.workspaceId}
        and owner_id = ${tenant.user.id}
        and thread_id = ${targetThreadId}
      order by created_at desc, id desc
      limit 10`;
    const threadPlan = summarizeExplain(threadExplain!['QUERY PLAN']);
    expect(threadPlan.indexes).toContain(
      'allrice_science_receipts_thread_recent_idx',
    );
    expect(threadPlan.seqScanTables).not.toContain(
      'allrice_science_delivery_receipts',
    );
    expect(threadPlan.sortNodes).toBe(0);
  });
});
