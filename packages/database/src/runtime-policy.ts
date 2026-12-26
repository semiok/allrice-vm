import { isPlatformAdmin } from './platform-authority.ts';
import { randomUUID } from 'node:crypto';
import {
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy-digest.ts';
export {
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy-digest.ts';

import {
  evaluateRuntimePolicy,
  PolicySnapshotSchema,
  matchesRuntimeActionApproval,
  matchesRuntimeInteractionResponse,
  RuntimeActionApprovalRequestSchema,
  RuntimeActionApprovalResponseSchema,
  RuntimeActionBindingSchema,
  runtimeContractEqual,
  RuntimePolicyControlsSchema,
  runtimeGovernedActions,
  UuidSchema,
  McpError,
  WorkAutomationSchema,
  type RequestContext,
  type RuntimeActionApprovalRequest,
  type RuntimeActionApprovalResponse,
  type RuntimeActionBinding,
} from '@allrice/contracts';
import type postgres from 'postgres';

import { getDatabase } from './core/client.ts';
import { readWorkAutomation } from './work-automation.ts';
import {
  requireTenantAdministrationAuthority,
  requireTenantAdministrationTarget,
} from './tenant-administration.ts';
import { checkCloudBindingAuthority } from './cloud-authority.ts';
import { requireDEntryToolOperationPolicy } from './d-entry-tool-operation.ts';
import type { RuntimeLedgerAdmission } from './runtime-ledger/types.ts';
import { checkMcpBindingAuthority } from './mcp-authority.ts';
import { assertLocalMcpApprovalAuthority } from './local-mcp-connections.ts';
import {
  checkBrowserBindingAuthority,
  lockBrowserBindingOperations,
} from './browser-control-authority.ts';
import { checkDEntryBrowserRun } from './d-entry-browser-run.ts';

type Transaction = postgres.TransactionSql;
type Database = ReturnType<typeof getDatabase>;
/** Device principals are not fabricated browser login sessions. */
export type RuntimePolicyPrincipal = Pick<
  RequestContext,
  'actor' | 'organizationId' | 'workspaceId' | 'requestId'
>;

/** What decided where a project may run, recorded as separate facts so the message to
 * the model can name every obstacle (one combined reason loses some). */
export interface ProjectLockPlatformFacts {
  lockArchitectures: readonly string[];
  bridgeArchitectures: readonly string[];
  /** The cloud's CPU, and what a resolve without `architecture` produces. */
  serverArchitecture: 'amd64' | 'arm64';
  /** The user asked to keep the task on the local machine; resolving (which runs
   * in the cloud) is refused too. */
  userLocalOnly: boolean;
  /** The task carries local files, so it can only execute locally. */
  localInputs: boolean;
  /** Only this tool call asked for local execution. */
  toolLocal: boolean;
  /** The user asked for cloud execution only. */
  cloudOnly: boolean;
  /** Cloud execution is on and granted to this employee (undefined: not known here). */
  cloudUsable: boolean | undefined;
  /** CPUs of the Bridges whose version supports this request; a Bridge missing a
   * feature it needs does not run it with a matching lock either. */
  currentBridgeArchitectures: readonly string[];
}

/** A uv lock pins wheels for one CPU architecture and no backend this call may use
 * has that architecture. */
export class ProjectLockPlatformError extends RuntimePolicyError {
  constructor(readonly facts: ProjectLockPlatformFacts) {
    super('project_lock_platform_mismatch');
  }
}

async function clock(transaction: Transaction) {
  const [row] = await transaction<
    { now: Date }[]
  >`select clock_timestamp() as now`;
  if (!row) throw new RuntimePolicyError('clock_unavailable');
  return row.now;
}

export async function assertRuntimePolicyIdentity(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  admin = false,
  lock = true,
) {
  const ctx = context;
  UuidSchema.parse(ctx.organizationId);
  UuidSchema.parse(ctx.actor.id);
  UuidSchema.parse(ctx.requestId);
  UuidSchema.parse(ctx.workspaceId);
  if (ctx.actor.type !== 'user' || !ctx.workspaceId)
    throw new RuntimePolicyError('identity_denied');
  // Re-read authoritative rows: stale request membership snapshots do not grant access.
  const rows = await transaction<{ role: string }[]>`
    select membership.role from allrice_memberships membership
    join allrice_users actor on actor.id = membership.user_id
    join allrice_organizations organization on organization.id = membership.organization_id
    join allrice_workspaces workspace on workspace.id = ${ctx.workspaceId}
      and workspace.organization_id = organization.id
    where membership.organization_id = ${ctx.organizationId}
      and membership.user_id = ${ctx.actor.id} and membership.active
      and (membership.workspace_id is null or membership.workspace_id = ${ctx.workspaceId})
      and actor.status = 'active' and organization.archived_at is null
      and workspace.archived_at is null
    ${lock ? transaction`for share of membership, actor, organization, workspace` : transaction``}
  `;
  if (
    !rows.some((row) => ['admin', 'member'].includes(row.role)) ||
    (admin && !(await isPlatformAdmin(ctx, transaction)))
  )
    throw new RuntimePolicyError('membership_denied');
  return ctx;
}

const identity = assertRuntimePolicyIdentity;

async function controlsFor(
  transaction: Transaction | Database,
  context: Pick<RuntimePolicyPrincipal, 'organizationId' | 'workspaceId'>,
  lock = true,
) {
  const [row] = await transaction<{ version: number; controls: unknown }[]>`
    select version, controls from allrice_runtime_policy_controls
    where organization_id = ${context.organizationId} and workspace_id = ${context.workspaceId}
    ${lock ? transaction`for update` : transaction``}
  `;
  const parsed = RuntimePolicyControlsSchema.safeParse(row?.controls);
  if (!parsed.success || parsed.data.version !== row?.version)
    throw new RuntimePolicyError('runtime_policy_missing_or_invalid');
  return parsed.data;
}

/** Existing policy authority, also used by finite saved-page verification. */
export { controlsFor as readRuntimePolicyControls };

async function audit(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  resourceId: string,
  action: string,
  reason: string,
  metadata: Record<string, unknown> = {},
) {
  await transaction`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type, resource_id,
      decision, reason, request_id, metadata
    ) values (${context.organizationId}, ${context.workspaceId}, ${context.actor.id},
      ${action}, 'runtime_operation', ${resourceId}, 'recorded', ${reason},
      ${context.requestId}, ${transaction.json(JSON.parse(JSON.stringify(metadata)))})
  `;
}

/** Existing workspace-admin service; platform administration uses its own actual issuer below. */
export async function setRuntimePolicyControls(
  context: RequestContext,
  input: unknown,
  expectedVersion: number | null,
  database: Database = getDatabase(),
) {
  const controls = RuntimePolicyControlsSchema.parse(input);
  if ((expectedVersion === null ? 1 : expectedVersion + 1) !== controls.version)
    throw new RuntimePolicyError('policy_version_conflict');
  return database.begin((transaction) =>
    persistPolicy(transaction, context, controls, expectedVersion, () =>
      identity(transaction, context, true),
    ),
  );
}

async function persistPolicy(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  controls: ReturnType<typeof RuntimePolicyControlsSchema.parse>,
  expectedVersion: number | null,
  authorize: () => Promise<unknown>,
  reason = 'explicit_admin_policy',
  actorOrganizationId = context.organizationId,
) {
  // Serializes initial insert as well as updates; this lock is never taken by dispatch.
  await transaction`select pg_advisory_xact_lock(hashtextextended(${`runtime-policy:${context.organizationId}:${context.workspaceId}`}, 0))`;
  const rows = await transaction<{ version: number; controls: unknown }[]>`
      select version, controls from allrice_runtime_policy_controls
      where organization_id = ${context.organizationId} and workspace_id = ${context.workspaceId} for update
    `;
  await authorize();
  if ((rows[0]?.version ?? null) !== expectedVersion)
    throw new RuntimePolicyError('policy_version_conflict');
  await transaction`
      insert into allrice_runtime_policy_controls (organization_id, workspace_id, version, controls)
      values (${context.organizationId}, ${context.workspaceId}, ${controls.version}, ${transaction.json(controls)})
      on conflict (organization_id, workspace_id) do update
      set version = excluded.version, controls = excluded.controls, updated_at = clock_timestamp()
    `;
  await audit(
    transaction,
    context,
    context.workspaceId!,
    'runtime.policy.updated',
    reason,
    {
      version: controls.version,
      before: rows[0]?.controls ?? null,
      after: controls,
      actorOrganizationId,
    },
  );
  return controls;
}

/** Target scope is not a fabricated login or target membership. No feature/grant changes. */
export async function setPlatformRuntimePolicyControls(
  context: RequestContext,
  target: { organizationId: string; workspaceId: string },
  input: unknown,
  expectedVersion: number | null,
  reason: string,
  database: Database = getDatabase(),
) {
  UuidSchema.parse(target.organizationId);
  UuidSchema.parse(target.workspaceId);
  const controls = RuntimePolicyControlsSchema.parse(input);
  if (!reason.trim() || reason.length > 500)
    throw new RuntimePolicyError('policy_reason_required');
  if ((expectedVersion === null ? 1 : expectedVersion + 1) !== controls.version)
    throw new RuntimePolicyError('policy_version_conflict');
  if (
    controls.rules.some(
      (rule) =>
        !(runtimeGovernedActions as readonly string[]).includes(rule.action),
    ) ||
    new Set(controls.rules.map((rule) => rule.action)).size !==
      controls.rules.length
  )
    throw new RuntimePolicyError('policy_rules_invalid');
  return database.begin((tx) =>
    persistPolicy(
      tx,
      { ...target, actor: context.actor, requestId: context.requestId },
      controls,
      expectedVersion,
      async () => {
        await requireTenantAdministrationAuthority(context, tx);
        await requireTenantAdministrationTarget(
          tx,
          target.organizationId,
          target.workspaceId,
        );
      },
      reason.trim(),
      context.organizationId,
    ),
  );
}

export async function getPlatformRuntimePolicyControls(
  context: RequestContext,
  organizationId: string,
  workspaceId: string,
  database: Database = getDatabase(),
) {
  UuidSchema.parse(organizationId);
  UuidSchema.parse(workspaceId);
  await requireTenantAdministrationAuthority(context, database);
  await requireTenantAdministrationTarget(
    database,
    organizationId,
    workspaceId,
  );
  const [row] = await database<{ version: number; controls: unknown }[]>`
    select version,controls from allrice_runtime_policy_controls where organization_id=${organizationId} and workspace_id=${workspaceId}`;
  if (!row)
    return { organizationId, workspaceId, version: null, controls: null };
  const controls = RuntimePolicyControlsSchema.parse(row.controls);
  if (row.version !== controls.version)
    throw new RuntimePolicyError('runtime_policy_missing_or_invalid');
  return { organizationId, workspaceId, version: row.version, controls };
}

type ApprovalRow = {
  id: string;
  runtime_request: unknown;
  runtime_response: unknown;
  runtime_binding_digest: string;
  runtime_control_version: number;
  runtime_consumed_at: Date | null;
  runtime_revoked_at: Date | null;
  runtime_expires_at: Date;
  status: string;
};

async function readApproval(
  transaction: Transaction,
  context: RequestContext,
  approvalId: string,
  lock = true,
) {
  const [row] = await transaction<ApprovalRow[]>`
    select * from allrice_approval_requests where id = ${UuidSchema.parse(approvalId)}
      and organization_id = ${context.organizationId} and workspace_id = ${context.workspaceId}
      and resource_type = 'runtime_operation' ${lock ? transaction`for update` : transaction``}
  `;
  if (!row) throw new RuntimePolicyError('approval_not_found');
  const request = RuntimeActionApprovalRequestSchema.parse(row.runtime_request);
  if (request.respondentId !== context.actor.id)
    throw new RuntimePolicyError('approval_actor_mismatch');
  return { row, request };
}

/** Binding must come from the registered server adapter, never an untrusted request body. */
async function checkBindingAuthority(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  input: unknown,
  browserWorkspaceWrite = false,
  allowBrowserContinuation = false,
) {
  const binding = RuntimeActionBindingSchema.parse(input);
  if (
    binding.task.scope.organizationId !== context.organizationId ||
    binding.task.scope.workspaceId !== context.workspaceId ||
    binding.requestedBy.type !== 'user' ||
    binding.requestedBy.id !== context.actor.id
  )
    throw new RuntimePolicyError('binding_scope_mismatch');
  if (binding.policy.source === 'd-entry-a5') {
    const { expiresAt: policyExpiresAt, continuedBrowser } =
      await requireDEntryToolOperationPolicy(
        transaction,
        binding,
        context.requestId,
        allowBrowserContinuation,
      );
    await assertPolicyTarget(transaction, context, binding);
    if (
      binding.action === 'cloud.browser.act' ||
      binding.action === 'cloud.browser.observe' ||
      binding.action === 'local.browser.act' ||
      binding.action === 'local.browser.observe'
    ) {
      await checkDEntryBrowserRun(transaction, context, binding, {
        workspaceWrite: browserWorkspaceWrite,
        allowBrowserContinuation,
      });
    } else if (binding.execution.targetKind === 'cloud_sandbox') {
      await checkCloudBindingAuthority(transaction, context, binding);
    } else {
      throw new RuntimePolicyError('resource_adapter_not_registered');
    }
    return { binding, policyExpiresAt, continuedBrowser };
  }
  const [run] = await transaction<
    {
      owner_id: string;
      policy_snapshot_id: string;
      execution_spec: unknown;
      state: string;
    }[]
  >`select owner_id, policy_snapshot_id, execution_spec, state from allrice_runs
    where id = ${binding.task.runId} and organization_id = ${context.organizationId}
      and workspace_id = ${context.workspaceId} for share`;
  if (
    !run ||
    run.owner_id !== context.actor.id ||
    !['queued', 'running', 'waiting_approval'].includes(run.state) ||
    run.policy_snapshot_id !== binding.policy.snapshotId ||
    runtimePolicyDigest(run.execution_spec) !==
      binding.task.frozenConfiguration.digest
  )
    throw new RuntimePolicyError('run_or_frozen_configuration_changed');
  const [withdrawn] =
    await transaction`select er.run_id from allrice_employee_runs er
    left join allrice_employee_assignments a on a.id=er.employee_assignment_id
    left join allrice_employees e on e.id=a.employee_id
    where er.run_id=${binding.task.rootRunId} and er.organization_id=${context.organizationId}
      and er.workspace_id=${context.workspaceId} and (a.id is null or not a.active or e.status<>'active'
        or exists(select 1 from allrice_platform_employee_tenant_assignments d
          where d.tenant_employee_id=a.employee_id and d.organization_id=a.organization_id and d.workspace_id=a.workspace_id and not d.active))`;
  if (withdrawn) throw new RuntimePolicyError('employee_access_revoked');
  const [snapshot] = await transaction<
    { payload: unknown; expires_at: Date; subject_id: string }[]
  >`
    select payload, expires_at, subject_id from allrice_policy_snapshots
    where id = ${binding.policy.snapshotId} and organization_id = ${context.organizationId} for share
  `;
  if (
    !snapshot ||
    snapshot.subject_id !== context.actor.id ||
    runtimePolicyDigest(snapshot.payload) !== binding.policy.digest ||
    snapshot.expires_at <= (await clock(transaction))
  )
    throw new RuntimePolicyError('frozen_policy_invalid');
  const payload = PolicySnapshotSchema.pick({
    memberships: true,
    grants: true,
  }).safeParse(snapshot.payload);
  if (
    !payload.success ||
    !payload.data.memberships.some(
      (membership) =>
        membership.active &&
        membership.userId === context.actor.id &&
        membership.organizationId === context.organizationId &&
        (membership.workspaceId === null ||
          membership.workspaceId === context.workspaceId) &&
        ['admin', 'member'].includes(membership.role),
    ) ||
    !payload.data.grants.some(
      (grant) =>
        grant.resourceType === 'job' &&
        grant.action === 'job:execute' &&
        (grant.workspaceId === null ||
          grant.workspaceId === context.workspaceId),
    )
  )
    throw new RuntimePolicyError('frozen_policy_permission_denied');
  await assertPolicyTarget(transaction, context, binding);
  if (
    binding.action === 'cloud.browser.act' ||
    binding.action === 'cloud.browser.observe' ||
    binding.action === 'local.browser.act' ||
    binding.action === 'local.browser.observe'
  ) {
    await checkBrowserBindingAuthority(transaction, context, binding);
    return { binding, policyExpiresAt: snapshot.expires_at };
  }
  if (binding.execution.targetKind === 'cloud_sandbox') {
    await checkCloudBindingAuthority(transaction, context, binding);
    return { binding, policyExpiresAt: snapshot.expires_at };
  }
  if (binding.execution.targetKind === 'cloud_mcp') {
    await checkMcpBindingAuthority(transaction, context, binding);
    return { binding, policyExpiresAt: snapshot.expires_at };
  }
  // Only sandbox input-transfer scopes enter the Bridge resolver, which
  // reconstructs exact inputs and current independent network authority.
  if (
    binding.execution.targetKind !== 'rice_bridge' ||
    (binding.dataScope.length > 0 &&
      (!['local.process.execute', 'local.python.execute'].includes(
        binding.action,
      ) ||
        binding.dataScope.some(
          (scope) =>
            scope.purpose !== 'execution_input' ||
            scope.destination !== 'external_service' ||
            !scope.externalNetwork ||
            !scope.authorizationId ||
            !scope.authorizationVersion,
        ))) ||
    binding.baseline.length > 0
  )
    throw new RuntimePolicyError('resource_adapter_not_registered');
  // Exact managed identity is eligible for command admission only; the
  // production resolver separately requires its immutable saved-source input.
  const [managedCommand] =
    binding.action === 'local.process.execute'
      ? await transaction`select id from allrice_bridge_managed_runtime_grants
    where id=${binding.execution.grantId} and device_id=${binding.execution.deviceId} and organization_id=${context.organizationId}
      and workspace_id=${context.workspaceId} and owner_id=${context.actor.id} and profile_version=1`
      : [];
  const [grant] =
    binding.action === 'local.pdf.read'
      ? await transaction<
          {
            root_fingerprint: string;
            runtime_generation: number;
            revoked_at: Date | null;
            device_revoked: Date | null;
          }[]
        >`
          select g.root_fingerprint,g.runtime_generation,g.revoked_at,d.revoked_at as device_revoked
          from allrice_bridge_pdf_runtime_grants g join allrice_bridge_devices d on d.id=g.device_id
          where g.id=${binding.execution.grantId} and d.id=${binding.execution.deviceId} and g.profile_version=1
            and g.organization_id=${context.organizationId} and g.workspace_id=${context.workspaceId} and g.owner_id=${context.actor.id}
            and d.organization_id=${context.organizationId} and d.workspace_id=${context.workspaceId} and d.owner_id=${context.actor.id}
          for share of g,d`
      : binding.action === 'local.python.execute' || !!managedCommand
        ? await transaction<
            {
              root_fingerprint: string;
              runtime_generation: number;
              revoked_at: Date | null;
              device_revoked: Date | null;
            }[]
          >`select g.root_fingerprint,g.runtime_generation,g.revoked_at,d.revoked_at as device_revoked
    from allrice_bridge_managed_runtime_grants g join allrice_bridge_devices d on d.id=g.device_id
    where g.id=${binding.execution.grantId} and d.id=${binding.execution.deviceId} and g.profile_version=1
      and g.organization_id=${context.organizationId} and g.workspace_id=${context.workspaceId} and g.owner_id=${context.actor.id}
      and d.organization_id=${context.organizationId} and d.workspace_id=${context.workspaceId} and d.owner_id=${context.actor.id}
    for share of g,d`
        : await transaction<
            {
              root_fingerprint: string;
              runtime_generation: number;
              revoked_at: Date | null;
              device_revoked: Date | null;
            }[]
          >`
    select folder.root_fingerprint, folder.runtime_generation, folder.revoked_at, device.revoked_at as device_revoked
    from allrice_bridge_devices device join allrice_bridge_folder_grants folder on folder.device_id = device.id
    where folder.id = ${binding.execution.grantId} and device.id = ${binding.execution.deviceId}
      and folder.organization_id = ${context.organizationId} and folder.workspace_id = ${context.workspaceId}
      and device.organization_id = ${context.organizationId} and device.workspace_id = ${context.workspaceId}
      and folder.owner_id = ${context.actor.id} and device.owner_id = ${context.actor.id}
    for share of device, folder
  `;
  if (
    !grant ||
    grant.revoked_at ||
    grant.device_revoked ||
    binding.execution.grantVersion !== grant.runtime_generation ||
    binding.execution.scopeDigest !== `sha256:${grant.root_fingerprint}`
  )
    throw new RuntimePolicyError('grant_revoked_or_changed');
  return { binding, policyExpiresAt: snapshot.expires_at };
}

async function assertPolicyTarget(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  binding: RuntimeActionBinding,
) {
  const [target] = await transaction<{ kind: string; state: string }[]>`
    select kind, state from allrice_execution_targets where id = ${binding.execution.targetId}
      and organization_id = ${context.organizationId} and workspace_id = ${context.workspaceId} for share
  `;
  if (
    !target ||
    target.kind !== binding.execution.targetKind ||
    !['online', 'degraded'].includes(target.state)
  )
    throw new RuntimePolicyError('target_unavailable');
}

async function checkBinding(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  input: unknown,
  resolveCurrentBinding: RuntimePolicyOptions['resolveCurrentBinding'],
  browserWorkspaceWrite = false,
  allowBrowserContinuation = false,
) {
  const { binding, policyExpiresAt, continuedBrowser } =
    await checkBindingAuthority(
      transaction,
      context,
      input,
      browserWorkspaceWrite,
      allowBrowserContinuation,
    );
  if (typeof resolveCurrentBinding !== 'function')
    throw new RuntimePolicyError('execution_adapter_missing');
  const current = RuntimeActionBindingSchema.parse(
    await resolveCurrentBinding({
      transaction,
      binding,
      allowBrowserContinuation,
    }),
  );
  if (!runtimeContractEqual(binding, current))
    throw new RuntimePolicyError('execution_binding_changed');
  if (policyExpiresAt <= (await clock(transaction)))
    throw new RuntimePolicyError('frozen_policy_invalid');
  return { binding, policyExpiresAt, continuedBrowser };
}

export type RuntimePolicyOptions = {
  context: RuntimePolicyPrincipal;
  /** Trusted adapter hooks, never public policy input. Root/child locks must
   * precede controls in BOTH execution admission and approval creation. The
   * final check runs after approval-row lock waits and writes, before commit. */
  lockCurrentBinding?: (input: {
    transaction: Transaction;
    binding: RuntimeActionBinding;
  }) => Promise<void>;
  assertFinalBinding?: (input: {
    transaction: Transaction;
    binding: RuntimeActionBinding;
  }) => Promise<void>;
  /** Server-owned adapter must resolve current command, baseline and target facts in this transaction.
   * Echoing the request binding is NOT a valid production implementation. Missing adapter fails closed.
   */
  resolveCurrentBinding: (input: {
    transaction: Transaction;
    binding: RuntimeActionBinding;
    /** `false` on read paths: the same checks without row locks. */
    lock?: boolean;
    allowBrowserContinuation?: boolean;
  }) => Promise<RuntimeActionBinding>;
  platformDeniedActions?: readonly string[];
};

async function lockPolicyBindingOperations(
  transaction: Transaction,
  context: RuntimePolicyPrincipal,
  binding: RuntimeActionBinding,
) {
  await lockBrowserBindingOperations(transaction, context, binding);
  if (binding.action !== 'cloud.process.execute') return;
  // Ledger admission already owns this root, but approval creation/decision
  // run in separate transactions. All three must enter root before policy/Job.
  // Do not take 703 here: a ledger caller already holds root before this hook.
  await transaction`select root_run_id from allrice_runtime_roots
    where root_run_id=${binding.task.rootRunId} and organization_id=${context.organizationId}
      and workspace_id=${context.workspaceId} for update`;
}

export function createRuntimePolicyAdmission(options: RuntimePolicyOptions) {
  const admit = async (
    input: Parameters<RuntimeLedgerAdmission>[0],
    browserWorkspaceWrite: boolean,
  ): ReturnType<RuntimeLedgerAdmission> => {
    const { transaction } = input;
    const permitsPending = input.phase === 'create' || input.phase === 'replay';
    await lockPolicyBindingOperations(
      transaction,
      options.context,
      input.binding,
    );
    const controls = await controlsFor(transaction, options.context);
    await identity(transaction, options.context);
    const { binding, policyExpiresAt, continuedBrowser } = await checkBinding(
      transaction,
      options.context,
      input.binding,
      options.resolveCurrentBinding,
      browserWorkspaceWrite,
      input.allowBrowserContinuation === true &&
        (input.phase === 'heartbeat' || input.phase === 'replay'),
    );
    const admitted = continuedBrowser
      ? { status: 'continuing_browser' as const }
      : undefined;
    const memberAutomation =
      input.phase === 'create'
        ? await readWorkAutomation(transaction, {
            organizationId: options.context.organizationId,
            workspaceId: options.context.workspaceId!,
            userId: options.context.actor.id,
          })
        : await operationWorkAutomation(
            transaction,
            binding.attempt.operationId,
          );
    const decision = evaluateRuntimePolicy(
      controls,
      binding,
      options.platformDeniedActions,
      memberAutomation?.available !== false
        ? memberAutomation?.settings
        : undefined,
    );
    if (decision.effect === 'deny')
      throw new RuntimePolicyError(decision.reason);
    // First create admission precedes insertion; the second is in the same
    // transaction after insertion. Only that final admission stores this fact.
    if (input.phase === 'create' && memberAutomation?.available) {
      const recorded =
        await transaction`update allrice_runtime_operations set member_automation=${transaction.json(memberAutomation)} where id=${binding.attempt.operationId} and member_automation is null returning id`;
      if (recorded.length)
        await audit(
          transaction,
          options.context,
          binding.attempt.operationId,
          'runtime.confirmation.recorded',
          decision.reason,
          {
            revision: memberAutomation.revision,
            settings: memberAutomation.settings,
            effect: decision.effect,
          },
        );
    }
    const digest = runtimePolicyDigest(binding);
    const rows = await transaction<ApprovalRow[]>`
      select * from allrice_approval_requests where organization_id = ${options.context.organizationId}
        and workspace_id = ${options.context.workspaceId} and resource_type = 'runtime_operation'
        and resource_id = ${binding.attempt.operationId} for update
    `;
    if (
      rows.length > 1 ||
      (rows[0] && rows[0].runtime_binding_digest !== digest)
    )
      throw new RuntimePolicyError('approval_binding_mismatch');
    const row = rows[0];
    const now = await clock(transaction);
    if (policyExpiresAt <= now)
      throw new RuntimePolicyError('frozen_policy_invalid');
    if (!row) {
      if (decision.effect === 'allow') return admitted;
      if (permitsPending && !continuedBrowser)
        return { status: 'waiting_user' };
      throw new RuntimePolicyError('approval_required');
    }
    // An administrator's later Allow does not erase this operation's old
    // rejection/revocation/expiry. Replanning requires a new operation identity.
    const request = RuntimeActionApprovalRequestSchema.parse(
      row.runtime_request,
    );
    if (
      row.runtime_revoked_at ||
      row.runtime_control_version !== controls.version ||
      row.runtime_expires_at <= now ||
      row.status !== 'approved' ||
      !runtimeContractEqual(request.binding, binding)
    ) {
      if (
        permitsPending &&
        decision.effect === 'ask' &&
        row.status === 'pending' &&
        row.runtime_control_version === controls.version &&
        runtimeContractEqual(request.binding, binding) &&
        !row.runtime_revoked_at &&
        row.runtime_expires_at > now
      )
        return { status: 'waiting_user' };
      throw new RuntimePolicyError('approval_invalid_or_stale');
    }
    // Renew/start checks cannot consume twice, but must still match the consumed exact approval.
    const snapshot = {
      request,
      response: row.runtime_response,
      consumedAt: null,
      revokedAt: null,
    };
    if (
      !matchesRuntimeActionApproval(snapshot, {
        trustedScope: binding.task.scope,
        task: binding.task,
        respondentId: options.context.actor.id,
        activeTurn: null,
        now: now.toISOString(),
        binding,
      })
    )
      throw new RuntimePolicyError('approval_binding_mismatch');
    if (input.phase === 'heartbeat' || continuedBrowser) {
      if (!row.runtime_consumed_at)
        throw new RuntimePolicyError('approval_not_consumed');
      return admitted;
    }
    if (input.phase === 'replay') return;
    if (row.runtime_consumed_at)
      throw new RuntimePolicyError('approval_already_consumed');
    if (input.phase === 'create') return;
    await transaction`update allrice_approval_requests set runtime_consumed_at = ${now} where id = ${row.id}`;
    await audit(
      transaction,
      options.context,
      binding.attempt.operationId,
      'runtime.approval.consumed',
      'exact_binding',
      { approvalId: row.id, digest },
    );
    const completedAt = await clock(transaction);
    if (policyExpiresAt <= completedAt)
      throw new RuntimePolicyError('frozen_policy_invalid');
    if (row.runtime_expires_at <= completedAt)
      throw new RuntimePolicyError('approval_invalid_or_stale');
  };
  return async (
    input: Parameters<RuntimeLedgerAdmission>[0],
    // A5 writers acquire the workspace write lock on their first authority read.
    { browserWorkspaceWrite = false } = {},
  ) => {
    await options.lockCurrentBinding?.(input);
    const result = await admit(input, browserWorkspaceWrite);
    await options.assertFinalBinding?.(input);
    return result;
  };
}

export async function operationWorkAutomation(
  tx: Transaction,
  operationId: string,
) {
  const [row] = await tx<
    { member_automation: { revision: number; settings: unknown } | null }[]
  >`select to_jsonb(o)->'member_automation' as member_automation from allrice_runtime_operations o where id=${operationId}`;
  return row?.member_automation
    ? {
        available: true,
        revision: row.member_automation.revision,
        settings: WorkAutomationSchema.parse(row.member_automation.settings),
      }
    : null;
}

export async function requestRuntimeActionApproval(
  options: RuntimePolicyOptions,
  bindingInput: unknown,
  lifetimeMs = 3_600_000,
  database: Database = getDatabase(),
): Promise<RuntimeActionApprovalRequest> {
  if (
    !Number.isInteger(lifetimeMs) ||
    lifetimeMs < 1_000 ||
    lifetimeMs > 3_600_000
  )
    throw new RuntimePolicyError('approval_lifetime_invalid');
  return database.begin(async (transaction) => {
    const requestedBinding = RuntimeActionBindingSchema.parse(bindingInput);
    await options.lockCurrentBinding?.({
      transaction,
      binding: requestedBinding,
    });
    await lockPolicyBindingOperations(
      transaction,
      options.context,
      requestedBinding,
    );
    const controls = await controlsFor(transaction, options.context);
    await identity(transaction, options.context);
    const { binding, policyExpiresAt } = await checkBinding(
      transaction,
      options.context,
      bindingInput,
      options.resolveCurrentBinding,
    );
    const decision = evaluateRuntimePolicy(
      controls,
      binding,
      options.platformDeniedActions,
      (await operationWorkAutomation(transaction, binding.attempt.operationId))
        ?.settings,
    );
    if (decision.effect !== 'ask')
      throw new RuntimePolicyError('approval_not_applicable');
    const digest = runtimePolicyDigest(binding);
    const existingRows = await transaction<ApprovalRow[]>`
      select * from allrice_approval_requests where organization_id = ${options.context.organizationId}
        and workspace_id = ${options.context.workspaceId} and resource_type = 'runtime_operation'
        and resource_id = ${binding.attempt.operationId} for update
    `;
    if (
      existingRows.length > 1 ||
      (existingRows[0] && existingRows[0].runtime_binding_digest !== digest)
    )
      throw new RuntimePolicyError('approval_binding_mismatch');
    const existing = existingRows[0];
    if (existing) {
      await options.assertFinalBinding?.({ transaction, binding });
      return RuntimeActionApprovalRequestSchema.parse(existing.runtime_request);
    }
    const now = await clock(transaction);
    if (policyExpiresAt <= now)
      throw new RuntimePolicyError('frozen_policy_invalid');
    const request = RuntimeActionApprovalRequestSchema.parse({
      contractVersion: 1,
      direction: 'request',
      kind: 'action_approval',
      requestId: randomUUID(),
      version: 1,
      requestDigest: digest,
      task: binding.task,
      respondentId: options.context.actor.id,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + lifetimeMs).toISOString(),
      approvalId: randomUUID(),
      binding,
    });
    await transaction`
      insert into allrice_approval_requests (id, organization_id, workspace_id, run_id, actor_id,
        resource_type, resource_id, action, input_digest, requested_at, runtime_request,
        runtime_binding_digest, runtime_control_version, runtime_expires_at)
      values (${request.approvalId}, ${options.context.organizationId}, ${options.context.workspaceId},
        ${binding.task.runId}, ${options.context.actor.id}, 'runtime_operation', ${binding.attempt.operationId},
        ${binding.action}, ${binding.inputDigest}, ${now}, ${transaction.json(request)},
        ${digest}, ${controls.version}, ${request.expiresAt})
    `;
    await audit(
      transaction,
      options.context,
      binding.attempt.operationId,
      'runtime.approval.requested',
      'exact_binding',
      { approvalId: request.approvalId, digest },
    );
    const completedAt = await clock(transaction);
    if (policyExpiresAt <= completedAt)
      throw new RuntimePolicyError('frozen_policy_invalid');
    if (Date.parse(request.expiresAt) <= completedAt.getTime())
      throw new RuntimePolicyError('approval_invalid_or_stale');
    await options.assertFinalBinding?.({ transaction, binding });
    return request;
  }) as Promise<RuntimeActionApprovalRequest>;
}

export async function getRuntimeActionApproval(
  context: RequestContext,
  approvalId: string,
  database: Database = getDatabase(),
) {
  return database.begin(async (transaction) => {
    await identity(transaction, context, false, false);
    const { row, request } = await readApproval(
      transaction,
      context,
      approvalId,
      false,
    );
    return {
      request,
      response: row.runtime_response,
      consumedAt: row.runtime_consumed_at?.toISOString() ?? null,
      revokedAt: row.runtime_revoked_at?.toISOString() ?? null,
    };
  });
}

export async function decideRuntimeActionApproval(
  context: RequestContext,
  approvalId: string,
  input: unknown,
  database: Database = getDatabase(),
) {
  const submitted = RuntimeActionApprovalResponseSchema.parse(input);
  return database.begin(async (transaction) => {
    // Discover an already stored approval in the authenticated owner scope;
    // do not use the submitted response to select a root. Re-read/validate the
    // approval below after taking root→operations→controls→approval locks.
    const [registered] = await transaction<{ runtime_request: unknown }[]>`
      select runtime_request from allrice_approval_requests where id=${UuidSchema.parse(approvalId)}
        and organization_id=${context.organizationId} and workspace_id=${context.workspaceId}
        and resource_type='runtime_operation' and runtime_request->>'respondentId'=${context.actor.id}`;
    if (!registered) throw new RuntimePolicyError('approval_not_found');
    const discovered = RuntimeActionApprovalRequestSchema.parse(
      registered.runtime_request,
    );
    await lockPolicyBindingOperations(transaction, context, discovered.binding);
    const controls = await controlsFor(transaction, context);
    await identity(transaction, context);
    const { row, request } = await readApproval(
      transaction,
      context,
      approvalId,
    );
    if (!runtimeContractEqual(request, discovered))
      throw new RuntimePolicyError('approval_binding_mismatch');
    const now = await clock(transaction);
    // Browser/device clocks are not authorization clocks. Stamp the accepted
    // response using PostgreSQL, just like request expiry and decided_at. For
    // retries preserve the first accepted timestamp, then compare every other
    // identity/decision field exactly; retrying never extends the approval.
    const response = {
      ...submitted,
      respondedAt:
        row.runtime_response === null
          ? now.toISOString()
          : RuntimeActionApprovalResponseSchema.parse(row.runtime_response)
              .respondedAt,
    };
    if (
      !matchesRuntimeInteractionResponse(request, response, {
        trustedScope: request.task.scope,
        task: request.task,
        respondentId: context.actor.id,
        activeTurn: null,
        now: now.toISOString(),
      })
    )
      throw new RuntimePolicyError('approval_response_mismatch');
    if (
      row.runtime_control_version !== controls.version ||
      row.runtime_revoked_at ||
      row.runtime_expires_at <= now
    )
      throw new RuntimePolicyError('approval_invalid_or_stale');
    if (row.runtime_response !== null) {
      if (!runtimeContractEqual(row.runtime_response, response))
        throw new RuntimePolicyError('approval_response_conflict');
      return response; // Exact response retry is acknowledged, NEVER consumes or dispatches.
    }
    if (row.status !== 'pending')
      throw new RuntimePolicyError('approval_not_pending');
    let policyExpiresAt: Date | null = null;
    if (response.decision === 'approved') {
      if (evaluateRuntimePolicy(controls, request.binding).effect === 'deny')
        throw new RuntimePolicyError('policy_denied');
      const authority = await checkBindingAuthority(
        transaction,
        context,
        request.binding,
      );
      policyExpiresAt = authority.policyExpiresAt;
      if (
        ['local.mcp.discover', 'local.mcp.call'].includes(
          request.binding.action,
        )
      ) {
        try {
          await assertLocalMcpApprovalAuthority(
            transaction,
            {
              organizationId: context.organizationId,
              workspaceId: request.task.scope.workspaceId,
              actorId: context.actor.id,
            },
            request.binding,
          );
        } catch (error) {
          if (error instanceof McpError)
            throw new RuntimePolicyError('local_mcp_authority_changed');
          throw error;
        }
      }
      const decidedAt = await clock(transaction);
      if (
        authority.policyExpiresAt <= decidedAt ||
        row.runtime_expires_at <= decidedAt
      )
        throw new RuntimePolicyError('approval_invalid_or_stale');
    }
    await transaction`update allrice_approval_requests set status = ${response.decision},
      decided_by = ${context.actor.id}, decided_at = ${now}, runtime_response = ${transaction.json(response)}
      where id = ${row.id}`;
    await audit(
      transaction,
      context,
      request.binding.attempt.operationId,
      'runtime.approval.decided',
      response.decision,
      { approvalId: row.id },
    );
    const completedAt = await clock(transaction);
    if (
      (policyExpiresAt && policyExpiresAt <= completedAt) ||
      row.runtime_expires_at <= completedAt
    )
      throw new RuntimePolicyError('approval_invalid_or_stale');
    return response;
  }) as Promise<RuntimeActionApprovalResponse>;
}

export async function revokeRuntimeActionApproval(
  context: RequestContext,
  approvalId: string,
  database: Database = getDatabase(),
) {
  return database.begin(async (transaction) => {
    await controlsFor(transaction, context);
    await identity(transaction, context);
    const { row, request } = await readApproval(
      transaction,
      context,
      approvalId,
    );
    if (!row.runtime_revoked_at) {
      await transaction`update allrice_approval_requests set runtime_revoked_at = clock_timestamp() where id = ${row.id}`;
      await audit(
        transaction,
        context,
        request.binding.attempt.operationId,
        'runtime.approval.revoked',
        'stop_future_admission',
        { approvalId: row.id },
      );
    }
    return { revoked: true, executionStopped: false }; // Device/OS stop requires later receipt evidence.
  });
}
