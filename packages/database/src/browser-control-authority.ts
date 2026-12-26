import { isPlatformAdmin } from './platform-authority.ts';
import { runtimeFeatureEnabled } from '@allrice/contracts';
import { bridgeSettingsView } from './bridge-settings.ts';
import type postgres from 'postgres';
import {
  BrowserCommandSchema,
  BrowserObservationSchema,
  BrowserProfileSchema,
  browserObservationCurrent,
  browserOriginAllowed,
  RuntimeActionBindingSchema,
  runtimeContractEqual,
  type ExecutionContext,
  type RuntimeActionBinding,
  type BrowserProfile,
  type BrowserObservation,
  type BrowserWorkspaceState,
  type LocalPreviewLease,
} from '@allrice/contracts';
import {
  RuntimePolicyError,
  runtimePolicyDigest as digest,
  type RuntimePolicyPrincipal,
} from './runtime-policy.ts';
import { getDatabase } from './core/client.ts';
import { currentLocalPreviewAuthority } from './local-preview-authority.ts';
import {
  currentStaticBrowserTarget,
  lockStaticBrowserWorkspacePolicy,
} from './static-browser.ts';
import type { StaticBrowserTarget } from '@allrice/contracts';

export const browserControlEnabled = () =>
  runtimeFeatureEnabled('ALLRICE_BROWSER_CONTROL_ENABLED') &&
  runtimeFeatureEnabled('ALLRICE_RUNTIME_POLICY_ENABLED');

/** Browser admission and its read-only projections must enter the ledger's
 * root lock before policy controls, browser rows or parent-operation checks.
 * Resolve the root/parent from the stored, same-owner input, not a client hint.
 * The root serializes all its operations, including a ledger call which has
 * already locked the child. These locks supplement, never replace, admission. */
export async function lockBrowserBindingOperations(
  tx: postgres.TransactionSql,
  ctx: RuntimePolicyPrincipal,
  raw: unknown,
  /** `false` on read paths: the same checks as plain snapshot reads. */
  lock = true,
) {
  const binding = RuntimeActionBindingSchema.parse(raw);
  if (
    ![
      'cloud.browser.act',
      'cloud.browser.observe',
      'local.browser.act',
      'local.browser.observe',
    ].includes(binding.action)
  )
    return;
  if (
    ctx.actor.type !== 'user' ||
    binding.requestedBy.type !== 'user' ||
    binding.requestedBy.id !== ctx.actor.id ||
    binding.task.scope.organizationId !== ctx.organizationId ||
    binding.task.scope.workspaceId !== ctx.workspaceId ||
    binding.task.scope.projectId !== null
  )
    throw new RuntimePolicyError('binding_scope_mismatch');
  const [stored] = await tx<
    {
      binding: unknown;
      payload: unknown;
      run_id: string;
      browser_workspace_id: string;
      cloud_interactive: boolean;
    }[]
  >`
    select i.binding,i.payload,w.run_id,i.browser_workspace_id,
      (w.job_id is null and w.transport='cloud'
        and w.execution_context->>'kind'='d-entry-a5-browser-workspace') as cloud_interactive from allrice_browser_operation_inputs i
    join allrice_browser_workspaces w on w.id=i.browser_workspace_id
    where i.operation_id=${binding.attempt.operationId} and w.organization_id=${ctx.organizationId}
      and w.workspace_id=${ctx.workspaceId} and w.owner_id=${ctx.actor.id}`;
  if (!stored || !runtimeContractEqual(stored.binding, binding))
    throw new RuntimePolicyError('browser_input_changed');
  const command = BrowserCommandSchema.parse(stored.payload);
  // The current action owns its own root. The adapter checks the separate
  // original opening's continuing authority without locking that older root.
  const crossRun =
    stored.run_id !== binding.task.runId &&
    binding.task.rootRunId === binding.task.runId &&
    binding.policy.source === 'd-entry-a5' &&
    stored.cloud_interactive &&
    binding.execution.targetKind === 'cloud_sandbox' &&
    command.actor === 'agent' &&
    ['observe', 'click', 'navigate'].includes(command.action.type);
  if (
    command.workspaceId !== stored.browser_workspace_id ||
    (!crossRun &&
      (stored.run_id !== binding.task.runId ||
        binding.task.rootRunId !== stored.run_id))
  )
    throw new RuntimePolicyError('browser_input_changed');
  const [root] = await tx`select root_run_id from allrice_runtime_roots
    where root_run_id=${binding.task.rootRunId} and organization_id=${ctx.organizationId}
      and workspace_id=${ctx.workspaceId} and task->'scope'=${tx.json(binding.task.scope)} ${lock ? tx`for update` : tx``}`;
  if (!root) throw new RuntimePolicyError('browser_authority_unavailable');
  // A newly registered child may not exist yet during ledger.createOperation;
  // its parent must still pass the full running/fence check below admission.
  if (command.action.type === 'request') {
    const [parent] = await tx`select o.id from allrice_runtime_operations o
      join allrice_browser_operation_inputs i on i.operation_id=o.id
      where o.id=${command.action.parentOperationId} and i.browser_workspace_id=${stored.browser_workspace_id}
      and o.root_run_id=${binding.task.rootRunId} and o.organization_id=${ctx.organizationId}
      and o.workspace_id=${ctx.workspaceId} ${lock ? tx`for share of o` : tx``}`;
    if (!parent)
      throw new RuntimePolicyError('browser_request_parent_unavailable');
  }
  if (lock)
    await tx`select id from allrice_runtime_operations where id=${binding.attempt.operationId}
    and root_run_id=${binding.task.rootRunId} and organization_id=${ctx.organizationId}
    and workspace_id=${ctx.workspaceId} for share`;
  const [unchanged] =
    await tx`select i.operation_id from allrice_browser_operation_inputs i
    join allrice_browser_workspaces w on w.id=i.browser_workspace_id
    where i.operation_id=${binding.attempt.operationId} and i.browser_workspace_id=${stored.browser_workspace_id}
      and i.binding=${tx.json(binding)} and i.payload=${tx.json(command)} and w.run_id=${stored.run_id}
      and w.organization_id=${ctx.organizationId} and w.workspace_id=${ctx.workspaceId} and w.owner_id=${ctx.actor.id}`;
  if (!unchanged) throw new RuntimePolicyError('browser_input_changed');
}
export type BrowserWorkspaceRow = {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  run_id: string;
  session_id: string;
  job_id: string;
  worker_id: string;
  job_lease_token: string;
  job_attempt: number;
  task_id: string | null;
  transport: 'cloud' | 'local';
  device_id: string | null;
  grant_id: string;
  grant_version: number;
  target_id: string;
  profile_id: string;
  profile: BrowserProfile;
  execution_context: ExecutionContext;
  state: BrowserWorkspaceState;
  desired_control: 'agent' | 'human' | 'paused' | 'closed';
  control_fence: number;
  acknowledged_fence: number;
  observation: BrowserObservation | null;
  expires_at: Date;
  stopped_at: Date | null;
  last_heartbeat_at: Date | null;
  execution_spec: unknown;
  policy_payload: unknown;
  policy_snapshot_id: string;
  employee_version_id: string;
  thread_generation: number;
  clock: Date;
  target_kind: string;
  target_state: string;
  target_capabilities: string[];
  target_metadata: Record<string, unknown>;
  preview?: LocalPreviewLease;
  staticTarget?: StaticBrowserTarget;
};
/** Same current identity check for HTTP and Worker. Never accepts stale membership arrays. */
export async function browserIdentity(
  tx: postgres.TransactionSql,
  ctx: RuntimePolicyPrincipal,
  admin = false,
  lock = true,
) {
  if (ctx.actor.type !== 'user' || !ctx.workspaceId)
    throw new RuntimePolicyError('browser_identity_denied');
  const rows = await tx<
    { role: string }[]
  >`select m.role from allrice_memberships m
    join allrice_users u on u.id=m.user_id and u.status='active'
    join allrice_organizations o on o.id=m.organization_id and o.archived_at is null
    join allrice_workspaces w on w.id=${ctx.workspaceId} and w.organization_id=o.id and w.archived_at is null
    where m.organization_id=${ctx.organizationId} and m.user_id=${ctx.actor.id} and m.active
    and (m.workspace_id is null or m.workspace_id=${ctx.workspaceId}) ${lock ? tx`for share of m,u,o,w` : tx``}`;
  if (
    !rows.some((row) => ['admin', 'member'].includes(row.role)) ||
    (admin && !(await isPlatformAdmin(ctx, tx)))
  )
    throw new RuntimePolicyError('membership_denied');
}
/** Mandatory before every action, request send and control acknowledgment. DB failure denies. */
export async function currentBrowserWorkspace(
  tx: postgres.TransactionSql,
  ctx: RuntimePolicyPrincipal,
  id: string,
  /** `false` on read paths: same checks, no row or ordering locks. */
  lock = true,
): Promise<BrowserWorkspaceRow> {
  if (!browserControlEnabled())
    throw new RuntimePolicyError('browser_control_disabled');
  await browserIdentity(tx, ctx, false, lock);
  if (lock) await lockStaticBrowserWorkspacePolicy(tx, ctx, id);
  // Queue event writers lock Job before Run. A multi-table FOR SHARE below
  // does not guarantee that order (the planner can lock Run first). Pin the
  // same-owner Job first so concurrent event flush/heartbeat cannot deadlock
  // the controller. This is ordering only: the full lease/authority predicate
  // below still rechecks every field after any wait.
  if (lock) {
    await tx`select j.id from allrice_jobs j
    join allrice_browser_workspaces w on w.job_id=j.id and w.run_id=j.run_id
      and w.organization_id=j.organization_id and w.workspace_id=j.workspace_id and w.owner_id=j.owner_id
    where w.id=${id} and w.organization_id=${ctx.organizationId}
      and w.workspace_id=${ctx.workspaceId} and w.owner_id=${ctx.actor.id} for share of j`;
    await lockBrowserWorkspaceGrant(tx, ctx, id);
  }
  const [w] = await tx<
    BrowserWorkspaceRow[]
  >`select w.*,g.target_id,t.kind as target_kind,t.state as target_state,t.capabilities as target_capabilities,t.metadata as target_metadata,
    r.execution_spec,r.policy_snapshot_id,p.payload as policy_payload,
    e.employee_version_id,c.thread_generation,clock_timestamp() as clock
    from allrice_browser_workspaces w join allrice_browser_control_grants g on g.id=w.grant_id
    and g.organization_id=w.organization_id and g.workspace_id=w.workspace_id and g.owner_id=w.owner_id
    join allrice_execution_targets t on t.id=g.target_id and t.organization_id=w.organization_id and t.workspace_id=w.workspace_id
    join allrice_runs r on r.id=w.run_id and r.organization_id=w.organization_id and r.workspace_id=w.workspace_id and r.owner_id=w.owner_id
    join allrice_employee_runs e on e.run_id=r.id and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id and e.owner_id=r.owner_id
    join allrice_employee_assignments a on a.id=e.employee_assignment_id and a.organization_id=e.organization_id and a.workspace_id=e.workspace_id and a.user_id=e.owner_id and a.active
    join allrice_employees pe on pe.id=a.employee_id and pe.organization_id=w.organization_id and pe.workspace_id=w.workspace_id and pe.status='active'
    join allrice_conversation_runtimes c on c.session_id=e.session_id and c.organization_id=e.organization_id and c.workspace_id=e.workspace_id and c.owner_id=e.owner_id
    join allrice_jobs j on j.id=w.job_id and j.run_id=w.run_id and j.organization_id=w.organization_id and j.workspace_id=w.workspace_id and j.owner_id=w.owner_id
    join allrice_policy_snapshots p on p.id=r.policy_snapshot_id and p.organization_id=w.organization_id and p.subject_id=w.owner_id
    where w.id=${id} and w.organization_id=${ctx.organizationId} and w.workspace_id=${ctx.workspaceId} and w.owner_id=${ctx.actor.id}
    and w.state not in ('closed','unknown') and w.expires_at>clock_timestamp()
    and g.enabled and g.revoked_at is null and g.version=w.grant_version and g.profile=w.profile
    and g.transport=w.transport and t.state='online'
    and r.state='running' and c.active_run_id=r.id and c.state='running' and e.session_id=w.session_id
    and j.status='running' and j.worker_id=w.worker_id and j.lease_token=w.job_lease_token and j.attempt=w.job_attempt
    and j.cancel_requested_at is null and j.lease_expires_at>clock_timestamp() and j.timeout_at>clock_timestamp()
    and p.expires_at>clock_timestamp()
    and e.execution_snapshot->'capabilitySnapshot'->'bindings'->'toolNames' ?
      case when exists(select 1 from allrice_local_browser_grants lg where lg.grant_id=w.grant_id and lg.purpose='local_preview') then 'local.preview.open'
        when w.transport='local' then 'local.browser.workspace' else 'browser.workspace' end
    and (w.transport<>'local' or e.execution_snapshot->'capabilitySnapshot'->'grantedCapabilities' ? 'network:outbound')
    ${lock ? tx`for share of w,g,t,r,e,a,pe,c,j,p` : tx``}`;
  if (!w) throw new RuntimePolicyError('browser_authority_unavailable');
  w.device_id = null;
  if (w.transport === 'local') {
    if (!bridgeSettingsView(w.target_metadata).settings.localBrowser)
      throw new RuntimePolicyError('browser_authority_unavailable');
    if (
      !runtimeFeatureEnabled('ALLRICE_LOCAL_BROWSER_ENABLED') ||
      w.target_kind !== 'rice_bridge' ||
      w.task_id !== null
    )
      throw new RuntimePolicyError('browser_authority_unavailable');
    const [local] = await tx<
      { device_id: string; purpose: string; persist_login: boolean }[]
    >`select l.device_id,g.purpose,g.persist_login from allrice_local_browser_workspaces l
      join allrice_local_browser_grants g on g.grant_id=l.grant_id and g.device_id=l.device_id
        and g.organization_id=l.organization_id and g.workspace_id=l.workspace_id and g.owner_id=l.owner_id
      join allrice_bridge_devices d on d.id=l.device_id and d.organization_id=l.organization_id and d.workspace_id=l.workspace_id and d.owner_id=l.owner_id
      join allrice_execution_targets t on t.id=${w.target_id} and t.target_key='bridge.'||d.id::text and t.metadata->>'bridgeDeviceId'=d.id::text
      where l.browser_workspace_id=${w.id} and l.organization_id=${w.organization_id} and l.workspace_id=${w.workspace_id}
        and l.owner_id=${w.owner_id} and l.grant_id=${w.grant_id} and l.released_at is null and g.cleanup_requested_at is null
        and d.revoked_at is null and d.last_seen_at>clock_timestamp()-interval '90 seconds'
        and (t.metadata->'environment' is null or t.metadata->'environment'='null'::jsonb or t.metadata->'environment'->>(case when g.purpose='local_preview' then 'preview' else 'browser' end)='ready')
        and (${BrowserProfileSchema.parse(w.profile).network === 'public_https'}=false or t.metadata->'environment'->>'version'='1')
        and (${BrowserProfileSchema.parse(w.profile).network === 'local_sites'}=false or t.metadata->'environment'->>'browserLocalSitesVersion'='1')
        and ((l.controller_lease_token is null and ${w.state}='starting') or l.lease_expires_at>clock_timestamp())
      ${lock ? tx`for share of l,g,d` : tx``}`;
    if (!local) throw new RuntimePolicyError('browser_authority_unavailable');
    const profile = BrowserProfileSchema.parse(w.profile);
    const environment = w.target_metadata.environment as
      { browserDefaultsVersion?: number } | undefined;
    if (
      (profile.lifetimeMs > 600000 ||
        profile.maximumFileBytes > 2000000 ||
        (profile.network === 'public_https' && local.persist_login)) &&
      environment?.browserDefaultsVersion !== 1
    )
      throw new RuntimePolicyError('local_browser_upgrade_required');
    w.device_id = local.device_id;
    if (local.purpose === 'static_artifact') {
      if (
        local.persist_login ||
        (w.target_metadata.environment as Record<string, unknown> | undefined)
          ?.staticBrowserVersion !== 1
      )
        throw new RuntimePolicyError('static_browser_authority_lost');
      try {
        w.staticTarget = await currentStaticBrowserTarget(tx, w, lock);
      } catch (error) {
        if (error instanceof RuntimePolicyError)
          throw new RuntimePolicyError('browser_authority_unavailable');
        throw error;
      }
    }
    if (local.purpose === 'local_preview') {
      if (local.persist_login)
        throw new RuntimePolicyError('browser_authority_unavailable');
      try {
        w.preview = await currentLocalPreviewAuthority(tx, ctx, w, lock);
      } catch (error) {
        if (error instanceof RuntimePolicyError)
          throw new RuntimePolicyError('browser_authority_unavailable');
        throw error;
      }
    }
  } else {
    if (
      w.target_kind !== 'cloud_sandbox' ||
      !w.target_capabilities.includes('browser.navigate') ||
      !w.task_id
    )
      throw new RuntimePolicyError('browser_authority_unavailable');
    const [task] = await tx`select id from allrice_managed_browser_tasks
      where id=${w.task_id} and job_id=${w.job_id} and job_attempt=${w.job_attempt} and run_id=${w.run_id}
        and status='running' and cancel_requested_at is null ${lock ? tx`for share` : tx``}`;
    if (!task) throw new RuntimePolicyError('browser_authority_unavailable');
  }
  w.profile = BrowserProfileSchema.parse(w.profile);
  w.observation = w.observation
    ? BrowserObservationSchema.parse(w.observation)
    : null;
  return w;
}
/** Grant-before-workspace matches revocation and prevents a control/heartbeat
 * transaction from deadlocking against a concurrent grant withdrawal. */
export async function lockBrowserWorkspaceGrant(
  tx: postgres.TransactionSql,
  ctx: RuntimePolicyPrincipal,
  id: string,
) {
  await lockStaticBrowserWorkspacePolicy(tx, ctx, id);
  await tx`select g.id from allrice_browser_control_grants g join allrice_browser_workspaces w on w.grant_id=g.id
    where w.id=${id} and w.organization_id=${ctx.organizationId} and w.workspace_id=${ctx.workspaceId} and w.owner_id=${ctx.actor.id}
      and g.organization_id=w.organization_id and g.workspace_id=w.workspace_id and g.owner_id=w.owner_id for share of g`;
  // Short local-controller requests may publish/ACK after admission. Serialize
  // them before taking shared input locks, avoiding lock-upgrade deadlocks.
  await tx`select id from allrice_browser_workspaces where id=${id} and organization_id=${ctx.organizationId}
    and workspace_id=${ctx.workspaceId} and owner_id=${ctx.actor.id} and transport='local' for update`;
}
export function browserCommandBinding(
  payload: unknown,
  profile: BrowserProfile,
  transport: 'cloud' | 'local' = 'cloud',
) {
  return {
    executableDigest: digest(
      transport === 'local'
        ? 'local-browser-control-v1'
        : 'managed-browser-control-v1',
    ),
    argumentsDigest: digest(payload),
    workingDirectoryDigest: digest(
      transport === 'local'
        ? 'device-owned-dedicated-browser-profile'
        : 'isolated-temporary-browser-profile',
    ),
    effectiveEnvironmentDigest: digest('no-imported-cookies'),
    networkPolicyDigest: digest(
      profile.network ? { network: profile.network } : profile.origins,
    ),
    toolchainDigest: digest(
      transport === 'local'
        ? 'local-chromium-pinned-proxy-v1'
        : 'managed-chromium-pinned-proxy-v1',
    ),
    budgetDigest: digest({
      timeoutMs: profile.lifetimeMs,
      maximumFileBytes: profile.maximumFileBytes,
    }),
  };
}
export async function checkBrowserBindingAuthority(
  tx: postgres.TransactionSql,
  ctx: RuntimePolicyPrincipal,
  binding: RuntimeActionBinding,
  lock = true,
) {
  await lockBrowserBindingOperations(tx, ctx, binding, lock);
  const [stored] = await tx<
    {
      binding: unknown;
      payload: unknown;
      browser_workspace_id: string;
      observation: unknown;
    }[]
  >`
    select binding,payload,browser_workspace_id,observation from allrice_browser_operation_inputs where operation_id=${binding.attempt.operationId}`;
  if (
    !stored ||
    !runtimeContractEqual(
      RuntimeActionBindingSchema.parse(stored.binding),
      binding,
    )
  )
    throw new RuntimePolicyError('browser_input_changed');
  const payload = BrowserCommandSchema.parse(stored.payload),
    w = await currentBrowserWorkspace(
      tx,
      ctx,
      stored.browser_workspace_id,
      lock,
    );
  if (
    payload.workspaceId !== w.id ||
    payload.profileId !== w.profile_id ||
    payload.fence !== w.control_fence ||
    w.acknowledged_fence !== w.control_fence ||
    w.state !== payload.actor ||
    binding.execution.targetKind !==
      (w.transport === 'local' ? 'rice_bridge' : 'cloud_sandbox') ||
    binding.execution.deviceId !== w.device_id ||
    binding.execution.targetId !== w.target_id ||
    binding.execution.grantId !== w.grant_id ||
    binding.execution.grantVersion !== w.grant_version ||
    binding.execution.scopeDigest !== digest(w.profile) ||
    binding.execution.workCopy.id !== w.profile_id ||
    binding.execution.workCopy.kind !==
      (w.transport === 'local' ? 'local_copy' : 'cloud_copy') ||
    binding.task.runId !== w.run_id ||
    binding.task.chatSessionId !== w.session_id ||
    binding.task.scope.organizationId !== w.organization_id ||
    binding.task.scope.workspaceId !== w.workspace_id ||
    binding.requestedBy.id !== w.owner_id ||
    binding.requestedBy.type !== 'user' ||
    binding.policy.snapshotId !== w.policy_snapshot_id ||
    binding.policy.digest !== digest(w.policy_payload) ||
    binding.task.frozenConfiguration.digest !== digest(w.execution_spec) ||
    binding.task.frozenConfiguration.employeeVersionId !==
      w.employee_version_id ||
    binding.attempt.generation !== w.thread_generation ||
    binding.attempt.fence !== 1 ||
    binding.inputDigest !== digest(payload) ||
    !runtimeContractEqual(
      binding.command,
      browserCommandBinding(payload, w.profile, w.transport),
    )
  )
    throw new RuntimePolicyError('browser_control_changed');
  const action = payload.action;
  if (
    binding.action !==
    (w.transport === 'local'
      ? action.type === 'observe'
        ? 'local.browser.observe'
        : 'local.browser.act'
      : action.type === 'observe'
        ? 'cloud.browser.observe'
        : 'cloud.browser.act')
  )
    throw new RuntimePolicyError('browser_action_changed');
  if (
    action.type !== 'observe' &&
    action.type !== 'navigate' &&
    action.type !== 'request'
  ) {
    const obs = w.observation;
    if (
      !obs ||
      payload.observationId !== obs.id ||
      !runtimeContractEqual(stored.observation, obs) ||
      !browserObservationCurrent(obs, {
        profileId: w.profile_id,
        fence: w.control_fence,
        now: w.clock.getTime(),
      })
    )
      throw new RuntimePolicyError('browser_observation_stale');
    const element = obs.elements.find((e) => e.id === action.elementId);
    if (
      !element ||
      (element.sensitive &&
        action.type !== 'sensitive_fill' &&
        action.type !== 'click')
    )
      throw new RuntimePolicyError('browser_element_denied');
  }
  if (
    (action.type === 'navigate' || action.type === 'request') &&
    !browserOriginAllowed(action.url, w.profile)
  )
    throw new RuntimePolicyError('browser_origin_denied');
  if (
    action.type === 'sensitive_fill' &&
    (payload.actor !== 'human' || !w.profile.allowHumanCredentials)
  )
    throw new RuntimePolicyError('browser_sensitive_input_denied');
  if (action.type === 'download' && !w.profile.allowDownloads)
    throw new RuntimePolicyError('browser_download_denied');
  if (action.type === 'upload' && !w.profile.allowUploads)
    throw new RuntimePolicyError('browser_upload_denied');
  if (
    action.type !== 'upload' &&
    (binding.baseline.length || binding.dataScope.length)
  )
    throw new RuntimePolicyError('browser_data_scope_changed');
  if (action.type === 'upload') {
    const content = {
      kind: 'storage_object',
      id: action.objectId,
      checksum: action.checksum,
    };
    if (
      !runtimeContractEqual(binding.baseline, [content]) ||
      !runtimeContractEqual(binding.dataScope, [
        {
          content,
          sourceTargetId: null,
          purpose: 'execution_input',
          destination:
            w.transport === 'local' ? 'local_write' : 'cloud_execution',
          authorizationId: binding.attempt.operationId,
          authorizationVersion: 1,
        },
      ])
    )
      throw new RuntimePolicyError('browser_upload_scope_changed');
    const [file] =
      await tx`select id from allrice_storage_objects where id=${action.objectId} and organization_id=${w.organization_id}
      and workspace_id=${w.workspace_id} and owner_id=${w.owner_id} and checksum=${action.checksum} and deleted_at is null
      and size_bytes<=${w.profile.maximumFileBytes} ${lock ? tx`for share` : tx``}`;
    if (!file) throw new RuntimePolicyError('browser_upload_unavailable');
  }
  if (action.type === 'request') {
    const [parent] =
      await tx`select o.id from allrice_runtime_operations o join allrice_browser_operation_inputs i on i.operation_id=o.id
      where o.id=${action.parentOperationId} and i.browser_workspace_id=${w.id} and o.snapshot->>'status'='running'
      and i.payload->>'actor'=${payload.actor} and (i.payload->>'fence')::integer=${payload.fence} ${lock ? tx`for share of o,i` : tx``}`;
    if (!parent)
      throw new RuntimePolicyError('browser_request_parent_unavailable');
  }
  return { binding, payload, workspace: w };
}
export async function readCurrentBrowserWorkspace(
  ctx: RuntimePolicyPrincipal,
  id: string,
  database = getDatabase(),
) {
  // Its own transaction writes nothing, so its locks never protected a write.
  return database.begin((tx) => currentBrowserWorkspace(tx, ctx, id, false));
}
