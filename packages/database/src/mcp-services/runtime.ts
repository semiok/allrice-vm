import { stageDEntryTaskWake } from '../d-entry-task-queue/wakeups.ts';
import { readDEntryLoginDispatchDeadline } from '../d-entry-account-model-selection.ts';
import { monotonicPortalDeadline } from '../d-entry-account-publication.ts';
import { readLockedDEntryGoalModelAdmission } from '../d-entry-task-queue/goal-admission.ts';
import { goalEvidence } from '../d-entry-goal-evidence.ts';
import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import type { RequestContext } from '@allrice/contracts';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import type postgres from 'postgres';
import { activeAssignmentPredicate } from '../employees/employee-instance-policy.ts';
import { mcpDispatchCutoff } from './dispatch-cutoff.ts';
import {
  appFilter,
  liveMcpServiceSubject,
  mcpDatabase,
  McpServiceError,
  mcpServiceScope,
  withMcpServiceWrite,
  type McpServiceAppScope,
  type McpServiceScope,
  type Envelope,
} from './common.ts';
import {
  configuredMcpServiceApps,
  mcpServicesDeploymentConfiguration,
} from './deployment.ts';
import {
  bplabsFeishuOrganizationId,
  type OrganizationFeishuSettings,
} from './organization-apps.ts';
import type { McpConnectionRow } from './connections.ts';

type Sql = postgres.Sql | postgres.TransactionSql;
export type McpRuntimePrincipal = McpServiceScope & {
  employeeInstanceId: string;
};
type RuntimeRow = McpConnectionRow & {
  slug: string;
  feishu_enabled: boolean | null;
  feishu_app_id: string | null;
  feishu_revision: number | null;
  feishu_secret: Envelope | null;
};

function ownedEmployee(
  sql: Sql,
  scope: McpServiceScope,
  employees: string[],
  workspace = sql`${scope.workspaceId}`,
) {
  return sql`from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_employees e on e.id=a.employee_id
    where i.id=any(${employees}::uuid[]) and i.organization_id=${scope.organizationId}
      and i.workspace_id=${workspace} and i.owner_id=${scope.personId}
      and i.archived_at is null and ${activeAssignmentPredicate(sql)}`;
}

function excluded(
  sql: Sql,
  company: McpServiceScope,
  workspace = sql`${company.workspaceId}`,
) {
  return sql`not exists (
    select 1 from allrice_user_mcp_employee_exclusions x
    where x.organization_id=${company.organizationId} and x.workspace_id=${workspace}
      and x.person_id=${company.personId} and x.employee_instance_id=i.id and x.app_key=c.app_key)`;
}

/** One snapshot reads the actual employee, personal connection, app and opt-out.
 * Only the Worker calls this credential-bearing reader. */
export async function readMcpRuntimeConnections(
  sql: Sql,
  scope: McpRuntimePrincipal,
  apps: readonly McpServiceAppKey[],
) {
  const rows = await sql<RuntimeRow[]>`
    select c.*, c.refresh_lease_until > clock_timestamp() as refresh_lease_live,
      o.slug, f.enabled as feishu_enabled, f.app_id as feishu_app_id,
      f.revision as feishu_revision, f.encrypted_app_secret as feishu_secret
    from allrice_user_mcp_connections c
    join allrice_organizations o on o.id=c.organization_id and o.archived_at is null
    left join allrice_organization_oauth_apps f on f.organization_id=c.organization_id
      and f.provider='feishu' and c.app_key='feishu'
    where c.organization_id=${scope.organizationId} and c.workspace_id=${scope.workspaceId}
      and c.person_id=${scope.personId} and c.status='active' and c.app_key=any(${[...apps]}::text[])
      and ${liveMcpServiceSubject(sql, scope)}
      and exists (select 1 ${ownedEmployee(sql, scope, [scope.employeeInstanceId])}
        and ${excluded(sql, scope)})
    order by c.app_key`;
  return rows.map((row) => ({
    connection: row,
    settings: {
      organizationId: scope.organizationId,
      slug: row.slug,
      app:
        row.feishu_revision === null
          ? null
          : {
              enabled: row.feishu_enabled === true,
              app_id: row.feishu_app_id,
              revision: row.feishu_revision,
              encrypted_app_secret: row.feishu_secret,
            },
    } satisfies OrganizationFeishuSettings,
  }));
}

/**
 * Identity and any task fences belong to the caller. PR1 writes acquire
 * assignments before instances, then company app and the connection. Its
 * exclusion writers hold the same connection lock, including absent opt-outs.
 */
export async function lockMcpRuntimeConnections(
  tx: postgres.TransactionSql,
  scope: McpServiceScope,
  employeeIds: string[],
  apps: readonly McpServiceAppKey[],
  write = false,
  workspaces = [scope.workspaceId],
) {
  const sameWorkspace = tx`any(${workspaces}::uuid[])`;
  await tx`select id from allrice_employee_assignments
    where organization_id=${scope.organizationId} and workspace_id=${sameWorkspace}
      and user_id=${scope.personId} and id in (
        select assignment_id from allrice_employee_instances
        where id=any(${employeeIds}::uuid[]) and organization_id=${scope.organizationId}
          and workspace_id=${sameWorkspace} and owner_id=${scope.personId}
      ) order by id for share nowait`;
  await tx`select i.id ${ownedEmployee(tx, scope, employeeIds, sameWorkspace)}
    order by i.id for share of i nowait`;
  if (apps.includes('feishu'))
    await tx`select provider from allrice_organization_oauth_apps
      where organization_id=${scope.organizationId} and provider='feishu' for share`;
  await tx`select app_key from allrice_user_mcp_connections
    where organization_id=${scope.organizationId} and person_id=${scope.personId}
      and workspace_id=${sameWorkspace} and app_key=any(${[...apps]}::text[])
    order by workspace_id, app_key ${write ? tx`for no key update` : tx`for share`}`;
}

export async function pinMcpGoalModelAttempt(
  tx: postgres.TransactionSql,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  retained: unknown,
  native: { modelAttemptId: string; modelCursor: number; turn: number },
) {
  const evidence = goalEvidence.safeParse(retained).data;
  const round = evidence?.rounds.at(-1);
  const attempt = evidence?.modelAttempts.find(
    (value) => value.nativeAttemptId === native.modelAttemptId,
  );
  if (
    !round ||
    !attempt ||
    evidence?.pause ||
    round.nativeTurn !== native.turn ||
    attempt.round !== round.round ||
    attempt.nativeAttemptCursor !== native.modelCursor
  )
    return null;
  const claim = await readLockedDEntryGoalModelAdmission(tx, host, root, {
    ...round,
    ...attempt,
  });
  return claim && { taskId: claim.id, runId: round.runId };
}

export type McpReceiptIdentity = {
  id: string;
  employeeInstanceId: string;
  nativeSessionId: string;
  taskId: string;
  tool: string;
  generation: number;
  argumentsDigest: string;
};
export type McpOperationOutcome =
  'dispatching' | 'unknown' | 'succeeded' | 'rejected' | 'user_checked';
type McpOperationReceipt = {
  id: string;
  tool: string;
  outcome: McpOperationOutcome;
  provider_reference: string | null;
};
type OperationRow = McpOperationReceipt & {
  employee_instance_id: string;
  native_session_id: string;
  task_id: string;
  connection_generation: number;
  arguments_digest: string;
};

function expiredMcpDispatch(sql: Sql) {
  return sql`outcome='dispatching' and created_at <= ${mcpDispatchCutoff(sql)}`;
}

function pendingMcpOutcome(sql: Sql) {
  return sql`outcome in ('dispatching','unknown') and (outcome='unknown' or (${expiredMcpDispatch(sql)}))`;
}

function visibleMcpOutcome(sql: Sql) {
  return sql`case when ${expiredMcpDispatch(sql)} then 'unknown' else outcome end`;
}

/** The connection row orders admission against opt-outs and in-flight writes.
 * An unresolved effect only prevents further writes for its own task. */
export async function claimMcpRuntimeOperation(
  tx: postgres.TransactionSql,
  scope: McpServiceAppScope,
  call: McpReceiptIdentity,
) {
  const [prior] = await tx<OperationRow[]>`
    select id, tool, ${visibleMcpOutcome(tx)} as outcome, provider_reference,
      employee_instance_id, native_session_id, task_id, connection_generation, arguments_digest
    from allrice_user_mcp_operation_receipts
    where ${appFilter(tx, scope)} and id=${call.id}`;
  if (prior) {
    if (
      prior.employee_instance_id !== call.employeeInstanceId ||
      prior.native_session_id !== call.nativeSessionId ||
      prior.task_id !== call.taskId ||
      prior.tool !== call.tool ||
      prior.connection_generation !== call.generation ||
      prior.arguments_digest !== call.argumentsDigest
    )
      throw new McpServiceError('MCP_CONNECTION_CHANGED');
    return { claimed: false as const, receipt: prior };
  }
  // Look up the current task separately from the app's recent dispatches.
  // The latter uses the connection and timestamp index range, skipping history.
  const [pending] = await tx<McpOperationReceipt[]>`
    select id, tool, outcome, provider_reference from (
      (select id, tool, ${visibleMcpOutcome(tx)} as outcome, provider_reference, 0 as priority
       from allrice_user_mcp_operation_receipts
       where ${appFilter(tx, scope)} and task_id=${call.taskId}
         and outcome in ('dispatching','unknown')
       limit 1)
      union all
      (select id, tool, outcome, provider_reference, 1 as priority
       from allrice_user_mcp_operation_receipts
       where ${appFilter(tx, scope)} and task_id<>${call.taskId}
         and outcome='dispatching' and created_at > ${mcpDispatchCutoff(tx)}
       order by created_at desc limit 1)
    ) pending order by priority limit 1`;
  if (pending) return { claimed: false as const, receipt: pending };
  const [inserted] = await tx<{ id: string }[]>`
    insert into allrice_user_mcp_operation_receipts
      (id, organization_id, workspace_id, person_id, app_key, employee_instance_id,
        native_session_id, task_id, tool, connection_generation, arguments_digest, outcome)
    values (${call.id}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.personId},
      ${scope.appKey}, ${call.employeeInstanceId}, ${call.nativeSessionId}, ${call.taskId},
      ${call.tool}, ${call.generation}, ${call.argumentsDigest}, 'dispatching')
    on conflict do nothing returning id`;
  if (!inserted) throw new McpServiceError('MCP_CONNECTION_CHANGED');
  return { claimed: true as const, id: inserted.id };
}

export async function settleMcpRuntimeOperation(
  sql: postgres.Sql,
  scope: McpServiceAppScope,
  id: string,
  outcome: 'succeeded' | 'rejected' | 'unknown',
  reference: string | null,
) {
  let settlementError: unknown;
  try {
    const [changed] = await sql<{ id: string }[]>`
      update allrice_user_mcp_operation_receipts set outcome=${outcome},
        provider_reference=${reference},
        settled_at=case when ${outcome}<>'unknown' then clock_timestamp() end,
        acknowledged_at=case when ${outcome}='rejected' then clock_timestamp() end
      where ${appFilter(sql, scope)} and id=${id} and outcome in ('dispatching','unknown')
      returning id`;
    if (changed) return;
  } catch (error) {
    settlementError = error;
  }
  // Confirm a write's exact receipt before interpreting a lost commit reply.

  const [committed] = await sql<{ id: string }[]>`
    select id from allrice_user_mcp_operation_receipts
    where ${appFilter(sql, scope)} and id=${id} and outcome=${outcome}
      and provider_reference is not distinct from ${reference}`;
  if (!committed)
    throw settlementError ?? new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE');
}

/** Delivery acknowledgement belongs to the original native occurrence,
 * including after its task enters a terminal state. */
export async function acknowledgeDeliveredMcpOperation(
  tx: postgres.TransactionSql,
  scope: Omit<McpServiceAppScope, 'loginSessionId'>,
  call: Pick<
    McpReceiptIdentity,
    | 'id'
    | 'taskId'
    | 'employeeInstanceId'
    | 'nativeSessionId'
    | 'generation'
    | 'argumentsDigest'
  >,
) {
  await tx`update allrice_user_mcp_operation_receipts
    set acknowledged_at=clock_timestamp()
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and person_id=${scope.personId} and app_key=${scope.appKey} and id=${call.id}
      and employee_instance_id=${call.employeeInstanceId}
      and native_session_id=${call.nativeSessionId} and task_id=${call.taskId}
      and connection_generation=${call.generation} and arguments_digest=${call.argumentsDigest}
      and outcome='succeeded' and acknowledged_at is null`;
}

export async function readMcpRuntimeReceipt(
  context: RequestContext,
  appKey: McpServiceAppKey,
  id: string | null,
  sql: Sql = mcpDatabase(),
) {
  const scope = { ...mcpServiceScope(context), appKey };
  const [row] = await sql<
    (McpOperationReceipt & { acknowledged_at: Date | null })[]
  >`
    select id, tool, ${visibleMcpOutcome(sql)} as outcome, provider_reference, acknowledged_at
    from allrice_user_mcp_operation_receipts
    where ${appFilter(sql, scope)}
      and ${id === null ? pendingMcpOutcome(sql) : sql`id=${id}`}
      and ${liveMcpServiceSubject(sql, scope)}
    order by created_at, id limit 1`;
  return row ?? null;
}

/** The caller is the original authenticated person, recording a check made
 * in the provider after an uncertain write. This never dispatches a tool. */
export function acknowledgeMcpRuntimeReceipt(
  context: RequestContext,
  appKey: McpServiceAppKey,
  id: string,
  sql = mcpDatabase(),
  options?: { portalExpiresAt?: number | undefined; signal?: AbortSignal },
) {
  const portalExpiresAt = options?.portalExpiresAt;
  const portal = monotonicPortalDeadline(portalExpiresAt);
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const loginDeadline = await readDEntryLoginDispatchDeadline(tx, context);
    const assertCurrent = () => {
      options?.signal?.throwIfAborted();
      if (
        performance.now() >= Math.min(loginDeadline, portal.publishBefore) ||
        (portalExpiresAt !== undefined && Date.now() >= portalExpiresAt)
      )
        throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
    };
    const scope = { ...subject, appKey };
    await tx`select app_key from allrice_user_mcp_connections
      where ${appFilter(tx, scope)} for no key update`;
    assertCurrent();
    const [checked] = await tx<
      { task_id: string }[]
    >`update allrice_user_mcp_operation_receipts set
      outcome=case when outcome='succeeded' then outcome else 'user_checked' end,
      settled_at=coalesce(settled_at, clock_timestamp()),
      acknowledged_at=clock_timestamp()
      where ${appFilter(tx, scope)} and id=${id} and acknowledged_at is null
        and (outcome='succeeded' or (${pendingMcpOutcome(tx)}))
      returning task_id`;
    if (checked)
      await stageDEntryTaskWake(tx, {
        personId: scope.personId,
        taskId: checked.task_id,
        kind: 'observe',
      });
    const receipt = await readMcpRuntimeReceipt(context, appKey, id, tx);
    assertCurrent();
    return receipt;
  });
}

export type McpDisclosurePin = {
  workspaceId: string;
  employeeInstanceId: string;
  appKey: McpServiceAppKey;
  generation: number;
  feishuAppId?: string;
  feishuRevision?: number;
  feishuTool?: string;
};

export function mcpDisclosureKey(pin: McpDisclosurePin) {
  return JSON.stringify([
    pin.workspaceId,
    pin.employeeInstanceId,
    pin.appKey,
    pin.generation,
    pin.feishuAppId ?? null,
    pin.feishuRevision ?? null,
    pin.feishuTool ?? null,
  ]);
}

/** Model and Web publication consume non-secret provenance in a single batch.
 * The Web process rechecks database app bindings without decrypting secrets. */
export async function readMcpRuntimeDisclosure(
  sql: Sql,
  scope: McpServiceScope,
  pins: readonly McpDisclosurePin[],
) {
  const allowed = new Set<string>();
  if (!pins.length) return allowed;
  const available = configuredMcpServiceApps();
  const deployedPins = pins.filter(({ appKey }) => available.has(appKey));
  if (!deployedPins.length) return allowed;
  const employees = [
    ...new Set(deployedPins.map((pin) => pin.employeeInstanceId)),
  ];
  const { hosted, feishu } = mcpServicesDeploymentConfiguration();
  const fallbackFeishuAppId =
    feishu.credentialsKey && feishu.secret ? (feishu.appId ?? null) : null;
  const sources = deployedPins.map((pin, ordinal) => ({
    ordinal,
    workspace: pin.workspaceId,
    employee: pin.employeeInstanceId,
    app: pin.appKey,
    generation: pin.generation,
    app_id: pin.feishuAppId ?? null,
    deployment_app_id:
      pin.appKey === 'feishu'
        ? fallbackFeishuAppId
        : (hosted.apps[pin.appKey] ?? null),
    revision: pin.feishuRevision ?? null,
    feishu_tool: pin.feishuTool ?? null,
  }));
  const approved = await sql<{ ordinal: number }[]>`
    with sources as (
      select * from jsonb_to_recordset(${sql.json(sources)}) as
        p(ordinal integer, workspace uuid, employee uuid, app text, generation integer, app_id text,
          deployment_app_id text, revision integer, feishu_tool text)
    )
    select p.ordinal from sources p
    join allrice_user_mcp_connections c on c.organization_id=${scope.organizationId}
      and c.workspace_id=p.workspace and c.person_id=${scope.personId}
      and c.app_key=p.app and c.connection_generation=p.generation and c.status='active'
    join allrice_organizations o on o.id=c.organization_id and o.archived_at is null
    left join allrice_organization_oauth_apps f on f.organization_id=o.id and f.provider='feishu'
    where ${liveMcpServiceSubject(sql, scope, sql`p.workspace`)}
      and exists (select 1 ${ownedEmployee(sql, scope, employees, sql`p.workspace`)}
        and i.id=p.employee and ${excluded(sql, scope, sql`p.workspace`)})
      and (case when p.app<>'feishu' then c.oauth_app_revision=0
        and (p.deployment_app_id is null or c.oauth_app_id=p.deployment_app_id)
      else (
        c.oauth_app_id=p.app_id and c.oauth_app_revision=p.revision
        and p.feishu_tool=any(c.feishu_tool_grants)
        and (not c.refresh_unconfirmed or c.refresh_lease_until>clock_timestamp())
        and case when f.provider is null then p.revision=0
          and o.id=${bplabsFeishuOrganizationId} and o.slug='bplabs' and p.app_id=p.deployment_app_id
        else f.enabled and f.encrypted_app_secret is not null and f.app_id=p.app_id
          and f.revision=p.revision end) end)`;
  for (const { ordinal } of approved)
    allowed.add(mcpDisclosureKey(deployedPins[ordinal]!));
  return allowed;
}
