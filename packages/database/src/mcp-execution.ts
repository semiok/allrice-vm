import { randomUUID } from 'node:crypto';
import { linkTaskOperationCall } from './task-clock.ts';
import { z } from 'zod';
import {
  FrozenMcpToolSchema,
  mcpCallIsReadOnly,
  McpCallInputSchema,
  McpDescribeInputSchema,
  McpError,
  McpExecutionPayloadSchema,
  RuntimeActionBindingSchema,
  RuntimeOperationSnapshotSchema,
  UuidSchema,
  runtimeContractEqual,
  type ExecutionContext,
  type FrozenMcpTool,
  type McpScope,
  type RuntimeActionBinding,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import {
  createMcpStore,
  readAuthorizedMcpToolCatalog,
  readManagedMcpModelTools,
} from './mcp-connections.ts';
import { managedMcpRunContext } from './mcp-managed-connections.ts';
import { mcpDeploymentConfigured } from './mcp-installation.ts';
import {
  assertEmployeeMcpAuthorization,
  createEmployeeMcpBindingStore,
} from './mcp-employee-bindings.ts';
import { createRuntimeOperationLedger } from './runtime-ledger/ledger.ts';
import { ensureRuntimeOperationRoot } from './runtime-ledger/root-service.ts';
import {
  createRuntimePolicyAdmission,
  requestRuntimeActionApproval,
  RuntimePolicyError,
  runtimePolicyDigest as digest,
  type RuntimePolicyPrincipal,
} from './runtime-policy.ts';
import {
  checkMcpBindingAuthority,
  mcpCommandBinding,
  mcpExecutionEnabled,
  mcpExecutionScopeDigest,
  mcpExecutionTargetId,
  mcpStableId,
} from './mcp-authority.ts';

type Database = ReturnType<typeof getDatabase>;
const snapshotSchema = z.object({
  mcpTools: z.array(FrozenMcpToolSchema).max(128).default([]),
  capabilitySnapshot: z.object({
    bindings: z.object({ toolNames: z.array(z.string()) }),
  }),
});
export function createMcpOperationLedger(
  context: RuntimePolicyPrincipal,
  database: Database = getDatabase(),
) {
  if (!context.workspaceId) throw new RuntimePolicyError('mcp_binding_denied');
  const policyOptions = {
    context,
    resolveCurrentBinding: async ({
      transaction,
      binding,
    }: {
      transaction: Parameters<typeof checkMcpBindingAuthority>[0];
      binding: RuntimeActionBinding;
    }) => {
      return (await checkMcpBindingAuthority(transaction, context, binding))
        .binding;
    },
  };
  return Object.assign(
    createRuntimeOperationLedger({
      database,
      admission: createRuntimePolicyAdmission(policyOptions),
      persistLease: async ({ transaction, lease }) => {
        if (lease.snapshot.binding.action !== 'cloud.mcp.call')
          throw new RuntimePolicyError('mcp_binding_denied');
        await transaction`insert into allrice_mcp_execution_attempts(operation_id,lease_token) values(${lease.snapshot.binding.attempt.operationId},${lease.leaseToken})`;
      },
    }),
    { policyOptions },
  );
}

async function readMcpRuntimeRun(ctx: ExecutionContext, database: Database) {
  if (!mcpExecutionEnabled())
    throw new RuntimePolicyError('runtime_policy_disabled');
  const owner = ctx.policySnapshot.subjectId;
  if (!ctx.workspaceId) throw new RuntimePolicyError('mcp_binding_denied');
  const [run] = await database<
    {
      project_id: string | null;
      execution_spec: unknown;
      execution_snapshot: unknown;
      policy_snapshot_id: string;
      policy: unknown;
      session_id: string;
      employee_assignment_id: string;
      employee_version_id: string;
      employee_id: string;
      thread_generation: number;
      timeout_at: Date;
      lease_token: string;
    }[]
  >`
    select r.project_id,r.execution_spec,e.execution_snapshot,r.policy_snapshot_id,p.payload as policy,e.session_id,e.employee_assignment_id,e.employee_version_id,v.employee_id,c.thread_generation,j.timeout_at,j.lease_token::text
    from allrice_runs r join allrice_employee_runs e on e.run_id=r.id and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id and e.owner_id=r.owner_id
    join allrice_jobs j on j.run_id=r.id and j.id=${ctx.jobId} and j.organization_id=r.organization_id and j.workspace_id=r.workspace_id and j.owner_id=r.owner_id
    join allrice_employee_versions v on v.id=e.employee_version_id
    join allrice_policy_snapshots p on p.id=r.policy_snapshot_id and p.organization_id=r.organization_id and p.subject_id=r.owner_id
    join allrice_conversation_runtimes c on c.session_id=e.session_id and c.organization_id=r.organization_id and c.workspace_id=r.workspace_id and c.owner_id=r.owner_id
    where r.id=${ctx.runId} and r.organization_id=${ctx.organizationId} and r.workspace_id=${ctx.workspaceId} and r.owner_id=${owner}
    and r.state='running' and c.active_run_id=r.id and c.state='running' and j.status='running' and j.worker_id=${ctx.worker.id}
    and j.lease_expires_at>clock_timestamp() and j.cancel_requested_at is null and j.timeout_at>clock_timestamp() and p.expires_at>clock_timestamp()`;
  if (!run || run.policy_snapshot_id !== ctx.policySnapshot.id)
    throw new RuntimePolicyError('mcp_run_or_worker_changed');
  const frozen = snapshotSchema.parse(run.execution_snapshot);
  if (!frozen.capabilitySnapshot.bindings.toolNames.includes('cloud.mcp.call'))
    throw new RuntimePolicyError('mcp_frozen_tool_not_allowed');
  const scope = {
    organizationId: ctx.organizationId,
    workspaceId: ctx.workspaceId,
    actorId: owner,
  };
  return { run, scope, frozen };
}

async function mcpConnectionToolPins(
  { run, scope, frozen }: Awaited<ReturnType<typeof readMcpRuntimeRun>>,
  connectionId: string,
  database: Database,
) {
  const [managed] =
    await database`select binding_id from allrice_mcp_binding_config where binding_id=${connectionId}
    and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} and managed_by=${scope.actorId}`;
  const pins = managed
    ? await createEmployeeMcpBindingStore({ database }).freeze(
        scope,
        run.employee_id,
        run.employee_version_id,
        undefined,
        connectionId,
      )
    : frozen.mcpTools;
  return pins.filter((tool) => tool.connectionId === connectionId);
}

/** Status exposes only the same tenant-authorized tool metadata as dispatch. */
export async function readMcpModelConnectionTools(
  input: { context: ExecutionContext; connectionId: string },
  database: Database = getDatabase(),
) {
  const active = await readMcpRuntimeRun(input.context, database);
  return currentMcpConnectionTools(
    active,
    UuidSchema.parse(input.connectionId),
    database,
  );
}

async function currentMcpConnectionTools(
  active: Awaited<ReturnType<typeof readMcpRuntimeRun>>,
  connectionId: string,
  database: Database,
) {
  const scope = {
    scope: active.scope,
    employeeAssignmentId: active.run.employee_assignment_id,
    employeeVersionId: active.run.employee_version_id,
  };
  const managed = await readManagedMcpModelTools(
    { ...scope, connectionIds: [connectionId] },
    database,
  );
  if (managed.length) return managed;
  return readAuthorizedMcpToolCatalog(
    {
      ...scope,
      frozenTools: active.frozen.mcpTools.filter(
        (tool) => tool.connectionId === connectionId,
      ),
    },
    database,
  );
}

/** Native refusals and unknown outcomes may never persist an attempt result.
 * Authorize the receipt by joining its original immutable execution pin. */
export async function readMcpModelOperationIds(
  input: {
    scope: McpScope;
    employeeAssignmentId: string;
    employeeVersionId: string;
    sessionId: string;
    operationIds: string[];
  },
  sql: Database = getDatabase(),
) {
  if (!input.operationIds.length || !mcpDeploymentConfigured()) return [];
  const { scope, sessionId, employeeAssignmentId, employeeVersionId } = input;
  const rows = await sql<{ operation_id: string; tool: FrozenMcpTool }[]>`
    select i.operation_id,i.payload->'tool' as tool
    from allrice_mcp_execution_inputs i
    join allrice_employee_runs e on e.run_id=i.run_id and e.owner_id=i.owner_id
      and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
      and e.session_id=${sessionId} and e.employee_assignment_id=${employeeAssignmentId}
      and e.employee_version_id=${employeeVersionId}
    where i.operation_id=any(${input.operationIds}::uuid[]) and i.owner_id=${scope.actorId}
      and i.organization_id=${scope.organizationId} and i.workspace_id=${scope.workspaceId}
    order by i.operation_id`;
  const approved = new Set(
    await readAuthorizedMcpToolCatalog(
      {
        scope,
        employeeAssignmentId,
        employeeVersionId,
        frozenTools: rows.map(({ tool }) => tool),
      },
      sql,
    ),
  );
  return rows
    .filter(({ tool }) => approved.has(tool))
    .map(({ operation_id }) => operation_id);
}

/** Shared selection for exact metadata reads and execution. */
async function resolveMcpRuntimeTool(
  input: { context: ExecutionContext; connectionId: string; tool: string },
  database: Database,
) {
  const active = await readMcpRuntimeRun(input.context, database);
  const { run, scope } = active;
  const matches = (
    await mcpConnectionToolPins(active, input.connectionId, database)
  ).filter(({ name }) => name === input.tool);
  if (matches.length !== 1)
    throw new RuntimePolicyError('mcp_frozen_tool_not_allowed');
  const tool = matches[0]!;
  const { endpoint } = await createMcpStore({ database }).assertAuthorized(
    scope,
    tool,
  );
  await assertEmployeeMcpAuthorization(
    database,
    scope,
    tool,
    run.employee_version_id,
  );
  return { run, scope, tool, endpoint };
}

/** Exact input metadata, not permission to execute. The actual call rechecks
 * the same selection and all existing approval/lease/unknown-effect rules. */
export async function describeMcpRuntimeTool(
  input: { context: ExecutionContext; arguments: unknown },
  database: Database = getDatabase(),
) {
  const args = McpDescribeInputSchema.parse(input.arguments);
  await managedMcpRunContext(input.context, database);
  const active = await readMcpRuntimeRun(input.context, database);
  const tools = await currentMcpConnectionTools(
    active,
    args.connectionId,
    database,
  );
  const tool = tools.find(({ name }) => name === args.tool);
  if (!tool) {
    if (
      active.frozen.mcpTools.some(
        ({ connectionId, name }) =>
          connectionId === args.connectionId && name === args.tool,
      )
    )
      throw new McpError('MCP_DENIED');
    throw new RuntimePolicyError('mcp_frozen_tool_not_allowed');
  }
  await managedMcpRunContext(input.context, database);
  return {
    connectionId: tool.connectionId,
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    schemaDigest: digest(tool.inputSchema),
    risk: tool.risk,
  };
}

/** The model chooses only an entry from this Run's already-frozen service tool
 * list. Job/Worker, target, credential revision and grant are server facts. */
export async function createMcpRuntimeOperation(
  input: {
    context: ExecutionContext;
    arguments: unknown;
    callId: string;
  },
  database: Database = getDatabase(),
) {
  if (!mcpExecutionEnabled())
    throw new RuntimePolicyError('runtime_policy_disabled');
  const args = McpCallInputSchema.parse(input.arguments),
    ctx = input.context,
    owner = ctx.policySnapshot.subjectId;
  // Canonicalization rejects non-JSON, sparse arrays and non-finite values.
  digest(args);
  if (
    !ctx.workspaceId ||
    !input.callId ||
    input.callId.length > 255 ||
    Buffer.byteLength(JSON.stringify(args.arguments)) > 131072
  )
    throw new RuntimePolicyError('invalid_tool_call');
  const { run, scope, tool, endpoint } = await resolveMcpRuntimeTool(
    {
      context: ctx,
      connectionId: args.connectionId,
      tool: args.tool,
    },
    database,
  );
  const readOnly = mcpCallIsReadOnly({
    endpoint,
    tool,
    arguments: args.arguments,
  });
  const payload = McpExecutionPayloadSchema.parse({
    capability: 'cloud.mcp.call',
    tool,
    arguments: args.arguments,
  });
  const key = `mcp-call:${ctx.runId}:${input.callId}`,
    operationId = mcpStableId(key),
    targetId = mcpExecutionTargetId(tool.connectionId);
  // Projection of an explicitly installed connector, not a fresh grant. The
  // adapter still checks the source binding and every per-tool revision live.
  await database`insert into allrice_execution_targets(id,organization_id,workspace_id,target_key,kind,label,state,capabilities,metadata)
    values(${targetId},${ctx.organizationId},${ctx.workspaceId},${`mcp.${tool.connectionId}`},'cloud_mcp','Authorized remote MCP service','online','["mcp.call"]',${database.json({ connectionId: tool.connectionId, statusSource: 'authorized_connector_projection' })}) on conflict(id) do nothing`;
  const binding = RuntimeActionBindingSchema.parse({
    task: {
      scope: {
        organizationId: ctx.organizationId,
        workspaceId: ctx.workspaceId,
        projectId: null,
      },
      chatSessionId: run.session_id,
      runId: ctx.runId,
      rootRunId: ctx.runId,
      parentRunId: null,
      frozenConfiguration: {
        employeeVersionId: run.employee_version_id,
        digest: digest(run.execution_spec),
      },
    },
    attempt: {
      operationId,
      attemptId: mcpStableId(`${key}:attempt`),
      attemptNumber: 1,
      generation: run.thread_generation,
      fence: 1,
    },
    requestedBy: { type: 'user', id: owner },
    policy: { snapshotId: run.policy_snapshot_id, digest: digest(run.policy) },
    execution: {
      targetId,
      targetKind: 'cloud_mcp',
      deviceId: null,
      grantId: tool.connectionId,
      grantVersion: tool.connectionRevision,
      scopeDigest: mcpExecutionScopeDigest(endpoint, payload),
      workCopy: { id: operationId, kind: 'remote_service' },
    },
    action: 'cloud.mcp.call',
    inputDigest: digest(payload),
    command: mcpCommandBinding(endpoint, payload),
    baseline: [],
    dataScope: [],
  });
  await database`insert into allrice_mcp_execution_inputs(operation_id,organization_id,workspace_id,owner_id,run_id,binding_id,job_id,worker_id,job_lease_token,binding,payload)
    values(${operationId},${ctx.organizationId},${ctx.workspaceId},${owner},${ctx.runId},${tool.connectionId},${ctx.jobId},${ctx.worker.id},${run.lease_token},${database.json(binding)},${database.json(JSON.parse(JSON.stringify(payload)))}) on conflict(operation_id) do nothing`;
  const [stored] = await database<
    {
      binding: unknown;
      payload: unknown;
      job_id: string;
      worker_id: string;
      job_lease_token: string;
    }[]
  >`select binding,payload,job_id,worker_id,job_lease_token from allrice_mcp_execution_inputs where operation_id=${operationId}`;
  if (
    !stored ||
    !runtimeContractEqual(stored.binding, binding) ||
    !runtimeContractEqual(stored.payload, payload) ||
    stored.job_id !== ctx.jobId ||
    stored.worker_id !== ctx.worker.id ||
    stored.job_lease_token !== run.lease_token
  )
    throw new RuntimePolicyError('idempotency_conflict');
  const principal = {
    actor: { type: 'user' as const, id: owner },
    organizationId: ctx.organizationId,
    workspaceId: ctx.workspaceId,
    requestId: randomUUID(),
  };
  const ledger = createMcpOperationLedger(principal, database);
  const budgets = await ensureRuntimeOperationRoot(
    ledger,
    binding.task,
    run.timeout_at.toISOString(),
    database,
  );
  const snapshot = await ledger.createOperation({
    snapshot: RuntimeOperationSnapshotSchema.parse({
      contractVersion: 1,
      binding,
      stepId: null,
      agentInstanceId: null,
      processId: null,
      cancelRequestId: null,
      idempotencyKey: mcpStableId(`${key}:delivery`),
      status: 'planned',
      result: null,
    }),
    reservations: budgets.map((b) => ({
      metric: b.metric,
      accountingId: mcpStableId(`${key}:meter:${b.metric}`),
      amount:
        b.metric === 'tool_calls'
          ? 1
          : b.metric === 'wall_time'
            ? 30000
            : b.metric === 'output_bytes'
              ? 1048576
              : 0,
    })),
  });
  await linkTaskOperationCall(
    database,
    binding.attempt.operationId,
    input.callId,
  );
  if (snapshot.status === 'waiting_user')
    await requestRuntimeActionApproval(
      ledger.policyOptions,
      binding,
      undefined,
      database,
    );
  return {
    snapshot,
    payload,
    readOnly,
    ledger,
    principal,
    scope,
    deadlineAt: run.timeout_at.toISOString(),
    context: ctx,
    jobLeaseToken: run.lease_token,
  };
}
