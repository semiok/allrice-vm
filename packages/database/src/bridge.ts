import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { preparePairedBrowserGrant } from './local-browser-grants.ts';
import { bridgeCapabilityReadinessView } from './bridge-settings.ts';

import {
  BridgeCommandPayloadSchema,
  BridgeCommandSchema,
  BridgeDeviceSchema,
  BridgeEnvironmentSchema,
  BridgeFolderGrantSchema,
  HeartbeatBridgeDeviceInputSchema,
  BridgeWorkspaceSelectionRequestSchema,
  CompleteBridgeCommandInputSchema,
  CompleteBridgeWorkspaceSelectionInputSchema,
  CreateBridgeFolderGrantInputSchema,
  CreateBridgePairingInputSchema,
  PairBridgeDeviceInputSchema,
  UuidSchema,
  type BridgeEnvironment,
  type BridgeCapability,
  type BridgeCommand,
  type BridgeCommandPayload,
  type BridgeDevice,
  type BridgeFolderGrant,
  type BridgeWorkspaceSelectionRequest,
  type ExecutionContext,
  type RequestContext,
  BridgeReadinessCapabilitySchema,
  LocalFilePayloadSchema,
  LocalFileResultSchema,
  localFileResultMatchesPayload,
  canonicalRuntimeBridgeJson,
} from '@allrice/contracts';

import { DataAccessError } from './data.ts';
import { getDatabase } from './core/client.ts';
import {
  requireTenantManagementScope,
  type TenantManagementTarget,
} from './tenant-management-scope.ts';

const onlineWindowSeconds = 90;
const maximumResultBytes = 500_000;
type JsonValue = Parameters<ReturnType<typeof getDatabase>['json']>[0];

function toJsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(value);
  return serialized === undefined
    ? null
    : (JSON.parse(serialized) as JsonValue);
}

interface DeviceRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  name: string;
  platform: 'macos-arm64' | 'macos-x64';
  protocol_version: number;
  capabilities: BridgeCapability[];
  last_seen_at: Date | null;
  created_at: Date;
  revoked_at: Date | null;
  client_version?: string | null;
  metadata?: Record<string, unknown>;
  foreground_busy?: boolean;
  browser_busy?: boolean;
}

interface GrantRow {
  id: string;
  device_id: string;
  label: string;
  root_fingerprint: string;
  created_at: Date;
  revoked_at: Date | null;
}

interface CommandRow {
  folder_event_id?: string | null;
  id: string;
  device_id: string;
  folder_grant_id: string;
  capability: BridgeCapability;
  arguments: Record<string, unknown>;
  status: BridgeCommand['status'];
  lease_token: string | null;
  created_at: Date;
  timeout_at: Date;
  result: unknown | null;
  summary: string | null;
  error_code: string | null;
}

interface WorkspaceSelectionRow {
  id: string;
  device_id: string;
  status: BridgeWorkspaceSelectionRequest['status'];
  lease_token: string | null;
  requested_at: Date;
}

interface AuthenticatedDeviceRow extends DeviceRow {
  token_hash: string;
}

export class BridgeDataError extends Error {
  constructor(
    public readonly code:
      | 'pairing_invalid'
      | 'device_unauthorized'
      | 'device_offline'
      | 'grant_missing'
      | 'command_unavailable'
      | 'lease_lost'
      | 'idempotency_conflict'
      | 'result_too_large',
  ) {
    super(code);
  }
}

const bridgeCommandFailureSummaries = {
  GRANT_NOT_FOUND: '此 Mac 缺少目录授权，请在 AllRice 助手重新选择工作区目录',
  FOLDER_NOT_FOUND: '已授权目录无法读取，请恢复目录或重新选择工作区',
  FOLDER_CHANGED: '已授权目录位置已变化，请重新确认工作区授权',
  PATH_OUTSIDE_ROOT: '请求路径超出已授权工作区',
  PATH_OUTSIDE_GRANT: '请求路径超出已授权工作区',
  WRITE_CONFLICT: '文件已变化，请重新读取后确认修改',
  FILE_RESULT_UNKNOWN: '本地操作结果待核实，不得自动重复执行',
  LOCAL_RESULT_UNKNOWN: '本地操作结果待核实，不得自动重复执行',
  broker_wait_timeout:
    '未及时收到 AllRice 助手完成回执，结果待核实，不得自动重复执行',
  command_timeout: 'AllRice 助手命令已到期，请核实本地执行状态',
  LOCAL_EXECUTION_FAILED: '本地操作未完成，请检查 AllRice 助手诊断信息',
} as const;

/** Preserve typed failures at the broker boundary without exposing local paths,
 * file contents or arbitrary client-provided messages to the model. */
export class BridgeCommandResultError extends BridgeDataError {
  readonly errorCode: keyof typeof bridgeCommandFailureSummaries;
  readonly summary: string;
  constructor(
    public readonly status: 'failed' | 'expired' | 'canceled' | 'unknown',
    code: string | null,
  ) {
    super('command_unavailable');
    this.errorCode =
      code && Object.hasOwn(bridgeCommandFailureSummaries, code)
        ? (code as keyof typeof bridgeCommandFailureSummaries)
        : status === 'unknown'
          ? 'LOCAL_RESULT_UNKNOWN'
          : 'LOCAL_EXECUTION_FAILED';
    this.summary = bridgeCommandFailureSummaries[this.errorCode];
  }
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizePairingCode(value: string) {
  const compact = value.replaceAll('-', '').toUpperCase();
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function actorId(context: RequestContext) {
  if (context.actor.type !== 'user') {
    throw new DataAccessError('authentication_required');
  }
  return context.actor.id;
}

function requireWorkspaceMember(context: RequestContext, workspaceId: string) {
  const userId = actorId(context);
  const allowed = context.memberships.some(
    (membership) =>
      membership.active &&
      membership.userId === userId &&
      membership.organizationId === context.organizationId &&
      (membership.workspaceId === null ||
        membership.workspaceId === workspaceId),
  );
  if (!allowed) throw new DataAccessError('authorization_denied');
  return userId;
}

function mapDevice(row: DeviceRow, now = Date.now()): BridgeDevice {
  // The shutdown heartbeat is recent too. Its explicit stopped/paused report
  // takes precedence over the heartbeat window, which only detects lost peers.
  const environment = BridgeEnvironmentSchema.safeParse(
    row.metadata?.environment,
  ).data;
  const paused = environment?.paused;
  const status = row.revoked_at
    ? 'revoked'
    : !paused &&
        row.last_seen_at &&
        row.last_seen_at.getTime() <= now &&
        now - row.last_seen_at.getTime() <= onlineWindowSeconds * 1_000
      ? 'online'
      : 'offline';
  return BridgeDeviceSchema.parse({
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    name: row.name,
    platform: row.platform,
    protocolVersion: row.protocol_version,
    capabilities: row.capabilities,
    status,
    ...(environment?.humanTerminalVersion === 1 ||
    environment?.humanTerminalVersion === 2
      ? { humanTerminalVersion: environment.humanTerminalVersion }
      : {}),
    ...(row.client_version !== undefined
      ? { clientVersion: row.client_version }
      : {}),
    lastSeenAt: row.last_seen_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null,
  });
}

function executionTargetCapabilities(capabilities: BridgeCapability[]) {
  return [
    ...(capabilities.some(
      (item) => item.startsWith('local.fs.') || item.startsWith('local.file.'),
    )
      ? (['files.read'] as const)
      : []),
    ...(capabilities.some((item) =>
      ['local.fs.write', 'local.fs.mkdir', 'local.file.save'].includes(item),
    )
      ? (['files.write'] as const)
      : []),
    ...(capabilities.some((item) => item.startsWith('local.git.'))
      ? (['git.read'] as const)
      : []),
  ];
}

async function syncBridgeExecutionTarget(
  device: DeviceRow,
  state: 'online' | 'offline' | 'revoked',
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
  environment?: BridgeEnvironment,
) {
  await sql`
    insert into allrice_execution_targets (
      organization_id, workspace_id, target_key, kind, label, state,
      capabilities, concurrency_limit, timeout_seconds, last_heartbeat_at,
      unavailable_reason, metadata
    ) values (
      ${device.organization_id}, ${device.workspace_id},
      ${`bridge.${device.id}`}, 'rice_bridge', ${device.name}, ${state},
      ${sql.json(executionTargetCapabilities(device.capabilities))}, 1, 120,
      ${state === 'online' ? device.last_seen_at : null},
      ${state === 'online' ? null : `bridge_${state}`},
      ${sql.json({
        bridgeDeviceId: device.id,
        platform: device.platform,
        protocolVersion: device.protocol_version,
        environment: environment ?? null,
      })}
    ) on conflict (organization_id, workspace_id, target_key) do update set
      label = excluded.label, state = excluded.state,
      capabilities = excluded.capabilities,
      last_heartbeat_at = excluded.last_heartbeat_at,
      unavailable_reason = excluded.unavailable_reason,
      metadata = allrice_execution_targets.metadata || excluded.metadata, updated_at = now()
  `;
}

function mapGrant(row: GrantRow): BridgeFolderGrant {
  return BridgeFolderGrantSchema.parse({
    id: row.id,
    deviceId: row.device_id,
    label: row.label,
    rootFingerprint: row.root_fingerprint,
    createdAt: row.created_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null,
  });
}

function mapCommand(row: CommandRow): BridgeCommand {
  if (!row.lease_token) throw new BridgeDataError('lease_lost');
  return BridgeCommandSchema.parse({
    id: row.id,
    deviceId: row.device_id,
    folderGrantId: row.folder_grant_id,
    status: row.status,
    payload: { capability: row.capability, arguments: row.arguments },
    leaseToken: row.lease_token,
    createdAt: row.created_at.toISOString(),
    timeoutAt: row.timeout_at.toISOString(),
  });
}

function mapWorkspaceSelection(
  row: WorkspaceSelectionRow,
): BridgeWorkspaceSelectionRequest {
  if (!row.lease_token) throw new BridgeDataError('lease_lost');
  return BridgeWorkspaceSelectionRequestSchema.parse({
    id: row.id,
    deviceId: row.device_id,
    status: row.status,
    leaseToken: row.lease_token,
    requestedAt: row.requested_at.toISOString(),
  });
}

async function audit(input: {
  organizationId: string;
  workspaceId: string;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  decision?: 'allowed' | 'denied' | 'recorded';
  reason: string;
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}) {
  const sql = getDatabase();
  await sql`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type,
      resource_id, decision, reason, request_id, metadata
    ) values (
      ${input.organizationId}, ${input.workspaceId}, ${input.actorId},
      ${input.action}, ${input.resourceType}, ${input.resourceId ?? null},
      ${input.decision ?? 'recorded'}, ${input.reason},
      ${input.requestId ?? null}, ${sql.json(toJsonValue(input.metadata ?? {}))}
    )
  `;
}

async function authenticatedDevice(token: string) {
  if (!token || token.length > 256) {
    throw new BridgeDataError('device_unauthorized');
  }
  const sql = getDatabase();
  const rows = await sql<AuthenticatedDeviceRow[]>`
    select d.id, d.organization_id, d.workspace_id, d.owner_id, d.name, d.platform,
      d.protocol_version, d.capabilities, d.token_hash, d.last_seen_at, d.created_at,
      d.revoked_at, t.metadata
    from allrice_bridge_devices d
    join allrice_users u on u.id=d.owner_id and u.status='active'
    left join allrice_execution_targets t on t.organization_id=d.organization_id
      and t.workspace_id=d.workspace_id and t.kind='rice_bridge'
      and t.target_key='bridge.'||d.id::text
    where d.token_hash = ${sha256(token)} and d.revoked_at is null limit 1
  `;
  const row = rows[0];
  if (!row) throw new BridgeDataError('device_unauthorized');
  return row;
}

export async function lockCurrentBridgeDevice(
  tx: postgres.TransactionSql,
  deviceId: string,
) {
  const [device] = await tx`
    select id from allrice_bridge_devices
    where id=${deviceId} and revoked_at is null for share`;
  if (!device) throw new BridgeDataError('device_unauthorized');
}

async function touchCurrentBridgeDevice(
  tx: postgres.TransactionSql,
  deviceId: string,
) {
  const [device] = await tx`
    update allrice_bridge_devices set last_seen_at=now(),updated_at=now()
    where id=${deviceId} and revoked_at is null returning id`;
  if (!device) throw new BridgeDataError('device_unauthorized');
}

export async function createBridgePairing(
  context: RequestContext,
  input: unknown,
) {
  const parsed = CreateBridgePairingInputSchema.parse(input);
  const ownerId = requireWorkspaceMember(context, parsed.workspaceId);
  const compact = randomBytes(4).toString('hex').toUpperCase();
  const code = `${compact.slice(0, 4)}-${compact.slice(4)}`;
  const id = randomUUID();
  const sql = getDatabase();
  const rows = await sql<{ expires_at: Date }[]>`
    insert into allrice_bridge_pairing_codes (
      id, organization_id, workspace_id, owner_id, device_name,
      code_hash, expires_at
    ) select
      ${id}, ${context.organizationId}, ${parsed.workspaceId}, ${ownerId},
      ${parsed.deviceName}, ${sha256(code)}, now() + interval '10 minutes'
    from allrice_users u where u.id=${ownerId} and u.status='active'
    returning expires_at
  `;
  if (!rows[0]) throw new DataAccessError('authorization_denied');
  await audit({
    organizationId: context.organizationId,
    workspaceId: parsed.workspaceId,
    actorId: ownerId,
    action: 'bridge.pairing.create',
    resourceType: 'bridge_pairing',
    resourceId: id,
    reason: 'workspace_member',
    requestId: context.requestId,
  });
  return {
    id,
    code,
    deviceName: parsed.deviceName,
    expiresAt: rows[0]!.expires_at.toISOString(),
  };
}

export async function pairBridgeDevice(input: unknown) {
  const parsed = PairBridgeDeviceInputSchema.parse(input);
  const code = normalizePairingCode(parsed.code);
  const token = `rb_${randomBytes(32).toString('base64url')}`;
  const sql = getDatabase();
  const result = await sql.begin(async (transaction) => {
    const pairings = await transaction<
      {
        id: string;
        organization_id: string;
        workspace_id: string;
        owner_id: string;
      }[]
    >`
      select id, organization_id, workspace_id, owner_id
      from allrice_bridge_pairing_codes
      where code_hash = ${sha256(code)} and used_at is null
        and expires_at > now()
      for update
    `;
    const pairing = pairings[0];
    if (!pairing) throw new BridgeDataError('pairing_invalid');
    // A computer belongs to an employee in a company. The workspace remains
    // an internal execution binding; another employee must never replace it.
    await transaction`
      select pg_advisory_xact_lock(hashtextextended(
        ${`bridge-owner:${pairing.organization_id}:${pairing.owner_id}`}, 0))
    `;
    const [member] = await transaction`
      select m.id from allrice_memberships m
      join allrice_users u on u.id=m.user_id and u.status='active'
      join allrice_organizations o on o.id=m.organization_id and o.archived_at is null
      join allrice_workspaces w on w.id=${pairing.workspace_id}
        and w.organization_id=o.id and w.archived_at is null
      where m.organization_id=${pairing.organization_id} and m.user_id=${pairing.owner_id}
        and m.active and (m.workspace_id is null or m.workspace_id=w.id)
      for share of m,u,o,w
    `;
    if (!member) throw new BridgeDataError('pairing_invalid');
    const replacedDevices = await transaction<DeviceRow[]>`
      update allrice_bridge_devices set revoked_at = now(), updated_at = now()
      where organization_id = ${pairing.organization_id}
        and owner_id = ${pairing.owner_id}
        and revoked_at is null
      returning id, organization_id, workspace_id, owner_id, name, platform,
        protocol_version, capabilities, last_seen_at, created_at, revoked_at
    `;
    if (replacedDevices.length) {
      const replacedIds = replacedDevices.map((device) => device.id);
      await transaction`
        update allrice_bridge_folder_grants set revoked_at = now()
        where device_id in ${transaction(replacedIds)} and revoked_at is null
      `;
      await transaction`
        update allrice_bridge_commands
        set status = 'canceled', completed_at = now(), updated_at = now(),
          error_code = 'device_replaced'
        where device_id in ${transaction(replacedIds)}
          and status in ('queued', 'claimed', 'running')
      `;
      await transaction`
        update allrice_bridge_workspace_selection_requests
        set status = 'canceled', completed_at = now(), updated_at = now(),
          error_code = 'device_replaced'
        where device_id in ${transaction(replacedIds)}
          and status in ('queued', 'claimed')
      `;
    }
    const rows = await transaction<DeviceRow[]>`
      insert into allrice_bridge_devices (
        organization_id, workspace_id, owner_id, name, platform,
        protocol_version, capabilities, token_hash, last_seen_at
      ) values (
        ${pairing.organization_id}, ${pairing.workspace_id},
        ${pairing.owner_id}, ${parsed.name}, ${parsed.platform},
        ${parsed.protocolVersion}, ${parsed.capabilities}, ${sha256(token)}, now()
      ) returning id, organization_id, workspace_id, owner_id, name,
        platform, protocol_version, capabilities, last_seen_at, created_at,
        revoked_at
    `;
    const row = rows[0]!;
    await transaction`
      update allrice_bridge_pairing_codes
      set used_at = now(), device_id = ${row.id}
      where id = ${pairing.id}
    `;
    return { device: row, replacedDevices };
  });
  const { device, replacedDevices } = result;
  for (const replaced of replacedDevices) {
    await audit({
      organizationId: replaced.organization_id,
      workspaceId: replaced.workspace_id,
      actorId: device.owner_id,
      action: 'bridge.device.revoke',
      resourceType: 'bridge_device',
      resourceId: replaced.id,
      reason: 'replaced_by_new_pairing',
      metadata: { replacementDeviceId: device.id },
    });
    await syncBridgeExecutionTarget(replaced, 'revoked');
  }
  await audit({
    organizationId: device.organization_id,
    workspaceId: device.workspace_id,
    actorId: device.owner_id,
    action: 'bridge.device.pair',
    resourceType: 'bridge_device',
    resourceId: device.id,
    reason: 'one_time_pairing_code',
    metadata: { platform: device.platform },
  });
  await syncBridgeExecutionTarget(device, 'online');
  return { device: mapDevice(device), deviceToken: token };
}

/** New Run admission has already authenticated this owner and workspace.
 * Reuse the Bridge presence interpretation, without granting any operation or
 * pinning a device. Dispatch still rechecks current ACLs, grants and approvals. */
export async function hasOnlineOwnedBridgeDevice(
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
) {
  const rows = await sql<DeviceRow[]>`
    select d.id, d.organization_id, d.workspace_id, d.owner_id, d.name,
      d.platform, d.protocol_version, d.capabilities, d.last_seen_at,
      d.created_at, d.revoked_at, t.metadata
    from allrice_bridge_devices d
    left join allrice_execution_targets t on t.organization_id=d.organization_id
      and t.workspace_id=d.workspace_id and t.kind='rice_bridge'
      and t.target_key='bridge.'||d.id::text
    where d.organization_id=${scope.organizationId}
      and d.workspace_id=${scope.workspaceId} and d.owner_id=${scope.ownerId}
      and d.revoked_at is null
  `;
  const now = Date.now();
  return rows.some((row) => mapDevice(row, now).status === 'online');
}

export async function listBridgeDevices(
  context: RequestContext,
  workspaceIdInput: string,
  sql = getDatabase(),
  administration?: TenantManagementTarget,
) {
  const workspaceId = UuidSchema.parse(workspaceIdInput);
  if (administration && administration.workspaceId !== workspaceId)
    throw new DataAccessError('authorization_denied');
  const managed = administration
    ? await requireTenantManagementScope(context, administration, sql)
    : null;
  const ownerId =
    managed?.subjectId ?? requireWorkspaceMember(context, workspaceId);
  const organizationId = managed?.organizationId ?? context.organizationId;
  const rows = await sql<DeviceRow[]>`
    select d.id, d.organization_id, d.workspace_id, d.owner_id, d.name, d.platform,
      d.protocol_version, d.capabilities, d.last_seen_at, d.created_at, d.revoked_at,
      t.metadata->'environment'->>'clientVersion' as client_version, t.metadata,
      (exists(select 1 from allrice_bridge_commands c where c.device_id=d.id and c.status in ('claimed','running'))
        or exists(select 1 from allrice_runtime_operations o where o.organization_id=d.organization_id and o.workspace_id=d.workspace_id
          and o.snapshot->'binding'->'execution'->>'deviceId'=d.id::text and o.snapshot->>'status' in ('granted','running')
          and (o.snapshot->'binding'->>'action' like 'local.fs.%' or o.snapshot->'binding'->>'action' like 'local.file.%' or o.snapshot->'binding'->>'action' in ('local.process.execute','local.mcp.discover','local.mcp.call')))) as foreground_busy,
      exists(select 1 from allrice_local_browser_workspaces l where l.device_id=d.id and l.released_at is null) as browser_busy
    from allrice_bridge_devices d
    left join allrice_execution_targets t on t.organization_id=d.organization_id
      and t.workspace_id=d.workspace_id and t.kind='rice_bridge'
      and t.target_key='bridge.'||d.id::text
    where d.organization_id = ${organizationId}
      and d.workspace_id = ${workspaceId} and d.owner_id = ${ownerId}
      and d.revoked_at is null
    order by d.last_seen_at desc nulls last, d.created_at desc
  `;
  if (rows.length === 0) return [];
  const grants = await sql<GrantRow[]>`
    select id, device_id, label, root_fingerprint, created_at, revoked_at
    from allrice_bridge_folder_grants
    where device_id in ${sql(rows.map((row) => row.id))}
      and revoked_at is null
    order by created_at
  `;
  const grantsByDevice = new Map<string, BridgeFolderGrant[]>();
  for (const row of grants) {
    const current = grantsByDevice.get(row.device_id) ?? [];
    current.push(mapGrant(row));
    grantsByDevice.set(row.device_id, current);
  }
  return rows.map((row) => {
    const device = mapDevice(row);
    return {
      ...device,
      folderGrants: grantsByDevice.get(row.id) ?? [],
      preparation:
        BridgeEnvironmentSchema.safeParse(row.metadata?.environment).data
          ?.preparation ?? [],
      readiness: BridgeReadinessCapabilitySchema.options.map((capability) => {
        const observed = bridgeCapabilityReadinessView(
          row.metadata ?? {},
          capability,
          device.status === 'online',
        );
        return {
          capability,
          ...observed,
          ...(observed.state === 'ready' &&
          (capability === 'local.browser'
            ? row.browser_busy
            : row.foreground_busy)
            ? { state: 'busy', reason: 'local_busy' }
            : {}),
          ...(device.status === 'online' &&
          (capability.startsWith('local.fs.') ||
            capability.startsWith('local.file.') ||
            capability.startsWith('local.git.')) &&
          !device.capabilities.includes(capability as BridgeCapability)
            ? {
                state: 'unsupported',
                reason: 'capability_not_advertised',
                missing: [capability],
              }
            : {}),
          ...(device.status === 'online' &&
          (capability.startsWith('local.fs.') ||
            capability.startsWith('local.file.') ||
            capability.startsWith('local.git.')) &&
          !grantsByDevice.get(row.id)?.length
            ? {
                state: 'unsupported',
                reason: 'folder_missing',
                missing: ['folder_grant'],
              }
            : {}),
          observedAt: device.lastSeenAt,
        };
      }),
    };
  });
}

export async function heartbeatBridgeDevice(token: string, input?: unknown) {
  const device = await authenticatedDevice(token);
  const advertised = input
    ? HeartbeatBridgeDeviceInputSchema.parse(input)
    : null;
  const sql = getDatabase();
  return sql.begin(async (tx) => {
    // Browser authority locks target before device. Take the same order; a
    // no-key lock still permits foreign-key checks when installing own grants.
    await tx`select id from allrice_execution_targets
      where organization_id=${device.organization_id} and workspace_id=${device.workspace_id}
        and target_key=${`bridge.${device.id}`} and kind='rice_bridge' for no key update`;
    const rows = await tx<DeviceRow[]>`
      update allrice_bridge_devices set
        protocol_version = ${advertised?.protocolVersion ?? device.protocol_version},
        capabilities = ${advertised?.capabilities ?? device.capabilities},
        last_seen_at = now(), updated_at = now()
      where id = ${device.id} and revoked_at is null
      returning id, organization_id, workspace_id, owner_id, name, platform,
        protocol_version, capabilities, last_seen_at, created_at, revoked_at
    `;
    const row = rows[0];
    if (!row) throw new BridgeDataError('device_unauthorized');
    const environment = advertised?.environment;
    await syncBridgeExecutionTarget(
      row,
      environment?.paused ? 'offline' : 'online',
      tx,
      environment,
    );
    if (environment && (environment.paused || environment.sandbox !== 'ready'))
      await tx`update allrice_bridge_runtime_profiles set profile=jsonb_set(profile,'{available}','false'::jsonb),reported_at=clock_timestamp()
        where device_id=${device.id}`;
    const reportedDevice = mapDevice({ ...row, metadata: { environment } });
    await preparePairedBrowserGrant(tx, reportedDevice, environment);
    return reportedDevice;
  });
}

export async function bridgeDeviceStatus(token: string) {
  const device = await authenticatedDevice(token);
  const sql = getDatabase();
  const grants = await sql<(GrantRow | { id: null })[]>`
    select g.id,g.device_id,g.label,g.root_fingerprint,g.created_at,g.revoked_at
    from allrice_bridge_devices d
    left join allrice_bridge_folder_grants g on g.device_id=d.id and g.revoked_at is null
    where d.id=${device.id} and d.revoked_at is null order by g.created_at`;
  if (!grants.length) throw new BridgeDataError('device_unauthorized');
  return {
    device: mapDevice(device),
    grants: grants.flatMap((grant) => (grant.id ? [mapGrant(grant)] : [])),
  };
}

export async function revokeCurrentBridgeDevice(token: string) {
  const device = await authenticatedDevice(token);
  const sql = getDatabase();
  await sql.begin(async (transaction) => {
    await transaction`
      update allrice_bridge_devices set revoked_at = now(), updated_at = now()
      where id = ${device.id} and revoked_at is null
    `;
    await transaction`
      update allrice_bridge_folder_grants set revoked_at = now()
      where device_id = ${device.id} and revoked_at is null
    `;
    await transaction`
      update allrice_bridge_commands
      set status = 'canceled', completed_at = now(), updated_at = now(),
        error_code = 'device_revoked'
      where device_id = ${device.id}
        and status in ('queued', 'claimed', 'running')
    `;
  });
  await audit({
    organizationId: device.organization_id,
    workspaceId: device.workspace_id,
    actorId: device.owner_id,
    action: 'bridge.device.revoke',
    resourceType: 'bridge_device',
    resourceId: device.id,
    reason: 'device_self_revoke',
  });
  await syncBridgeExecutionTarget(device, 'revoked');
}

export async function createBridgeFolderGrant(token: string, input: unknown) {
  const device = await authenticatedDevice(token);
  const parsed = CreateBridgeFolderGrantInputSchema.parse(input);
  const sql = getDatabase();
  const grant = await sql.begin(async (transaction) => {
    const lockedDevices = await transaction<{ id: string }[]>`
      select id from allrice_bridge_devices
      where id = ${device.id} and revoked_at is null
      for no key update
    `;
    if (!lockedDevices[0]) {
      throw new BridgeDataError('device_unauthorized');
    }
    await transaction`
      update allrice_bridge_folder_grants set revoked_at = now()
      where device_id = ${device.id} and revoked_at is null
        and root_fingerprint <> ${parsed.rootFingerprint}
    `;
    const rows = await transaction<GrantRow[]>`
      insert into allrice_bridge_folder_grants (
        organization_id, workspace_id, owner_id, device_id, label,
        root_fingerprint
      ) values (
        ${device.organization_id}, ${device.workspace_id}, ${device.owner_id},
        ${device.id}, ${parsed.label}, ${parsed.rootFingerprint}
      ) on conflict (device_id, root_fingerprint) do update set
        label = excluded.label, revoked_at = null
      returning id, device_id, label, root_fingerprint, created_at, revoked_at
    `;
    return rows[0]!;
  });
  await audit({
    organizationId: device.organization_id,
    workspaceId: device.workspace_id,
    actorId: device.owner_id,
    action: 'bridge.folder_grant.create',
    resourceType: 'bridge_folder_grant',
    resourceId: grant.id,
    reason: 'device_owner_confirmed_local_root',
    metadata: { deviceId: device.id, label: grant.label },
  });
  return mapGrant(grant);
}

export async function revokeBridgeDevice(
  context: RequestContext,
  workspaceIdInput: string,
  deviceIdInput: string,
) {
  const workspaceId = UuidSchema.parse(workspaceIdInput);
  const deviceId = UuidSchema.parse(deviceIdInput);
  const ownerId = requireWorkspaceMember(context, workspaceId);
  const sql = getDatabase();
  const rows = await sql<DeviceRow[]>`
    update allrice_bridge_devices set revoked_at = now(), updated_at = now()
    where id = ${deviceId} and organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId} and owner_id = ${ownerId}
      and revoked_at is null
    returning id, organization_id, workspace_id, owner_id, name, platform,
      protocol_version, capabilities, last_seen_at, created_at, revoked_at
  `;
  const device = rows[0];
  if (!device) throw new DataAccessError('not_found');
  await sql`
    update allrice_bridge_folder_grants set revoked_at = now()
    where device_id = ${deviceId} and revoked_at is null
  `;
  await sql`
    update allrice_bridge_commands
    set status = 'canceled', completed_at = now(), updated_at = now(),
      error_code = 'device_revoked'
    where device_id = ${deviceId} and status in ('queued', 'claimed', 'running')
  `;
  await audit({
    organizationId: context.organizationId,
    workspaceId,
    actorId: ownerId,
    action: 'bridge.device.revoke',
    resourceType: 'bridge_device',
    resourceId: deviceId,
    reason: 'device_owner',
    requestId: context.requestId,
  });
  await syncBridgeExecutionTarget(device, 'revoked');
}

export async function revokeBridgeFolderGrant(
  context: RequestContext,
  workspaceIdInput: string,
  grantIdInput: string,
) {
  const workspaceId = UuidSchema.parse(workspaceIdInput);
  const grantId = UuidSchema.parse(grantIdInput);
  const ownerId = requireWorkspaceMember(context, workspaceId);
  const sql = getDatabase();
  const grant = await sql.begin(async (transaction) => {
    const rows = await transaction<
      { id: string; device_id: string; label: string }[]
    >`
      update allrice_bridge_folder_grants folder_grant set revoked_at = now()
      from allrice_bridge_devices device
      where folder_grant.id = ${grantId}
        and folder_grant.device_id = device.id
        and folder_grant.organization_id = ${context.organizationId}
        and folder_grant.workspace_id = ${workspaceId}
        and folder_grant.owner_id = ${ownerId}
        and device.organization_id = ${context.organizationId}
        and device.workspace_id = ${workspaceId}
        and device.owner_id = ${ownerId}
        and device.revoked_at is null
        and folder_grant.revoked_at is null
      returning folder_grant.id, folder_grant.device_id, folder_grant.label
    `;
    const row = rows[0];
    if (!row) throw new DataAccessError('not_found');
    await transaction`
      update allrice_bridge_commands
      set status = 'canceled', completed_at = now(), updated_at = now(),
        error_code = 'folder_grant_revoked'
      where folder_grant_id = ${grantId}
        and status in ('queued', 'claimed', 'running')
    `;
    return row;
  });
  await audit({
    organizationId: context.organizationId,
    workspaceId,
    actorId: ownerId,
    action: 'bridge.folder_grant.revoke',
    resourceType: 'bridge_folder_grant',
    resourceId: grantId,
    reason: 'workspace_owner_disconnected_local_root',
    requestId: context.requestId,
    metadata: { deviceId: grant.device_id, label: grant.label },
  });
}

export async function requestBridgeWorkspaceSelection(
  context: RequestContext,
  workspaceIdInput: string,
  deviceIdInput: string,
) {
  const workspaceId = UuidSchema.parse(workspaceIdInput);
  const deviceId = UuidSchema.parse(deviceIdInput);
  const ownerId = requireWorkspaceMember(context, workspaceId);
  const sql = getDatabase();
  const request = await sql.begin(async (transaction) => {
    const devices = await transaction<{ id: string }[]>`
      select id from allrice_bridge_devices
      where id = ${deviceId}
        and organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and revoked_at is null
        and last_seen_at > now() - (${onlineWindowSeconds} * interval '1 second')
        and last_seen_at <= now()
        and not exists (
          select 1 from allrice_execution_targets t
          where t.organization_id=${context.organizationId}
            and t.workspace_id=${workspaceId} and t.kind='rice_bridge'
            and t.target_key='bridge.'||${deviceId}::text
            and t.metadata->'environment'->'paused'='true'::jsonb
        )
      for update
    `;
    if (!devices[0]) throw new BridgeDataError('device_offline');
    await transaction`
      update allrice_bridge_workspace_selection_requests
      set status = 'canceled', completed_at = now(), updated_at = now(),
        error_code = 'superseded'
      where device_id = ${deviceId} and status in ('queued', 'claimed')
    `;
    const rows = await transaction<WorkspaceSelectionRow[]>`
      insert into allrice_bridge_workspace_selection_requests (
        organization_id, workspace_id, owner_id, device_id
      ) values (
        ${context.organizationId}, ${workspaceId}, ${ownerId}, ${deviceId}
      ) returning id, device_id, status, lease_token, requested_at
    `;
    return rows[0]!;
  });
  await sql`select pg_notify('allrice_bridge_workspace_selection', ${deviceId})`;
  await audit({
    organizationId: context.organizationId,
    workspaceId,
    actorId: ownerId,
    action: 'bridge.workspace_selection.request',
    resourceType: 'bridge_workspace_selection',
    resourceId: request.id,
    reason: 'workspace_owner_requested_native_picker',
    requestId: context.requestId,
    metadata: { deviceId },
  });
  return { id: request.id, status: request.status };
}

export async function claimNextBridgeWorkspaceSelection(token: string) {
  const device = await authenticatedDevice(token);
  const leaseToken = randomUUID();
  const sql = getDatabase();
  const request = await sql.begin(async (transaction) => {
    await touchCurrentBridgeDevice(transaction, device.id);
    await transaction`
      update allrice_bridge_workspace_selection_requests
      set status = 'failed', completed_at = now(), updated_at = now(),
        error_code = 'selection_timeout'
      where device_id = ${device.id} and status = 'claimed'
        and claimed_at < now() - interval '10 minutes'
    `;
    const rows = await transaction<WorkspaceSelectionRow[]>`
      with candidate as (
        select id from allrice_bridge_workspace_selection_requests
        where device_id = ${device.id} and status = 'queued'
        order by requested_at for update skip locked limit 1
      )
      update allrice_bridge_workspace_selection_requests request
      set status = 'claimed', lease_token = ${leaseToken},
        claimed_at = now(), updated_at = now()
      from candidate where request.id = candidate.id
      returning request.id, request.device_id, request.status,
        request.lease_token, request.requested_at
    `;
    return rows[0] ?? null;
  });
  return request ? mapWorkspaceSelection(request) : null;
}

export async function completeBridgeWorkspaceSelection(
  token: string,
  requestIdInput: string,
  input: unknown,
) {
  const device = await authenticatedDevice(token);
  const requestId = UuidSchema.parse(requestIdInput);
  const parsed = CompleteBridgeWorkspaceSelectionInputSchema.parse(input);
  const sql = getDatabase();
  const retainLateReceipt = async () => {
    const receipt = toJsonValue({
      status: parsed.status,
      grantId: parsed.grantId ?? null,
      errorCode: parsed.errorCode ?? null,
    });
    const [late] = await sql<{ status: 'failed' | 'canceled' }[]>`
      with live as materialized (
        select id as live_id from allrice_bridge_devices where id=${device.id}
          and revoked_at is null for share
      )
      update allrice_bridge_workspace_selection_requests set
        late_receipt=${sql.json(receipt)},late_receipt_at=coalesce(late_receipt_at,clock_timestamp())
      from live where id=${requestId} and device_id=live.live_id and lease_token=${parsed.leaseToken}
        and (status='canceled' or (status='failed' and error_code='selection_timeout'))
        and (late_receipt is null or late_receipt=${sql.json(receipt)})
      returning status`;
    return late ? { status: late.status, receiptAcknowledged: true } : null;
  };
  const [completed] = await sql<
    {
      status: string;
      lease_token: string | null;
      selected_grant_id: string | null;
      error_code: string | null;
    }[]
  >`select status,lease_token,selected_grant_id,error_code from allrice_bridge_workspace_selection_requests where id=${requestId} and device_id=${device.id} and status in ('succeeded','failed','canceled')`;
  if (completed) {
    if (
      completed.lease_token === parsed.leaseToken &&
      completed.status === parsed.status &&
      completed.selected_grant_id === (parsed.grantId ?? null) &&
      completed.error_code === (parsed.errorCode ?? null)
    )
      return { status: parsed.status };
    const late = await retainLateReceipt();
    if (late) return late;
    throw new BridgeDataError('lease_lost');
  }
  if (parsed.status === 'succeeded') {
    const grants = await sql<{ id: string }[]>`
      select id from allrice_bridge_folder_grants
      where id = ${parsed.grantId!} and device_id = ${device.id}
        and organization_id = ${device.organization_id}
        and workspace_id = ${device.workspace_id}
        and owner_id = ${device.owner_id} and revoked_at is null
    `;
    if (!grants[0]) throw new BridgeDataError('grant_missing');
  }
  const rows = await sql<{ id: string }[]>`
    with live as materialized (
      select id as live_id from allrice_bridge_devices where id=${device.id}
        and revoked_at is null for share
    )
    update allrice_bridge_workspace_selection_requests set
      status = ${parsed.status}, selected_grant_id = ${parsed.grantId ?? null},
      error_code = ${parsed.errorCode ?? null}, completed_at = now(),
      updated_at = now()
    from live where id = ${requestId} and device_id = live.live_id
      and lease_token = ${parsed.leaseToken} and status = 'claimed'
    returning id
  `;
  if (!rows[0]) {
    // A lost HTTP ACK must not turn a confirmed picker/grant into failure.
    // Only the identical terminal result with the original lease is replayable.
    const [prior] = await sql<
      {
        status: string;
        lease_token: string | null;
        selected_grant_id: string | null;
        error_code: string | null;
      }[]
    >`select status,lease_token,selected_grant_id,error_code from allrice_bridge_workspace_selection_requests where id=${requestId} and device_id=${device.id}`;
    if (
      prior &&
      prior.lease_token === parsed.leaseToken &&
      prior.status === parsed.status &&
      prior.selected_grant_id === (parsed.grantId ?? null) &&
      prior.error_code === (parsed.errorCode ?? null)
    )
      return { status: parsed.status };
    const late = await retainLateReceipt();
    if (late) return late;
    throw new BridgeDataError('lease_lost');
  }
  await audit({
    organizationId: device.organization_id,
    workspaceId: device.workspace_id,
    actorId: device.owner_id,
    action: 'bridge.workspace_selection.complete',
    resourceType: 'bridge_workspace_selection',
    resourceId: requestId,
    decision: parsed.status === 'succeeded' ? 'allowed' : 'denied',
    reason: parsed.errorCode ?? 'native_picker_confirmed_local_root',
    metadata: { deviceId: device.id, grantId: parsed.grantId ?? null },
  });
  return { status: parsed.status };
}

export async function claimNextBridgeCommand(token: string) {
  const device = await authenticatedDevice(token);
  const leaseToken = randomUUID();
  const sql = getDatabase();
  // Expiry needs no new admission and must not hold a command while acquiring
  // folder/device authority. It also runs when no live command is available.
  await sql`update allrice_bridge_commands set status='expired',completed_at=now(),updated_at=now(),error_code='command_timeout'
    where device_id=${device.id} and status='queued' and timeout_at<=now()`;
  const command = await sql.begin(async (transaction) => {
    const [candidate] = await transaction<
      { id: string; folder_event_id: string | null }[]
    >`select c.id,c.folder_event_id from allrice_bridge_commands c
      where c.device_id=${device.id} and c.status='queued' and c.timeout_at>clock_timestamp() and c.capability=any(${device.capabilities})
        and (c.capability not like 'local.file.%' or c.session_id is null or exists(select 1 from allrice_chat_sessions s
          where s.id=c.session_id and s.organization_id=c.organization_id and s.workspace_id=c.workspace_id
            and s.owner_id=c.owner_id and s.execution_generation='3.x'))
      order by c.created_at limit 1`;
    if (!candidate) return null;
    if (candidate.folder_event_id) {
      try {
        const { assertFolderTriggerEventAuthority } =
          await import('./folder-triggers.ts');
        await assertFolderTriggerEventAuthority(
          transaction,
          candidate.folder_event_id,
          {
            organizationId: device.organization_id,
            workspaceId: device.workspace_id,
            ownerId: device.owner_id,
          },
        );
      } catch (error) {
        if (!(error instanceof DataAccessError)) throw error;
        await transaction`update allrice_bridge_commands set status='canceled',error_code='FOLDER_RULE_UNAVAILABLE',completed_at=clock_timestamp(),updated_at=clock_timestamp() where id=${candidate.id} and status='queued'`;
        return null;
      }
    } else await touchCurrentBridgeDevice(transaction, device.id);
    const rows = await transaction<CommandRow[]>`
      with candidate as (
        select c.id from allrice_bridge_commands c
        where c.id = ${candidate.id} and c.device_id = ${device.id} and c.status = 'queued'
          and c.timeout_at > now()
          and c.capability=any(${device.capabilities})
          and (c.capability not like 'local.file.%' or c.session_id is null or exists(select 1 from allrice_chat_sessions s
            where s.id=c.session_id and s.organization_id=c.organization_id and s.workspace_id=c.workspace_id
              and s.owner_id=c.owner_id and s.execution_generation='3.x'))
        order by c.created_at for update skip locked limit 1
      )
      update allrice_bridge_commands command
      set status = 'claimed', lease_token = ${leaseToken},
        claimed_at = now(), updated_at = now()
      from candidate where command.id = candidate.id
      returning command.folder_event_id, command.id, command.device_id, command.folder_grant_id,
        command.capability, command.arguments, command.status,
        command.lease_token, command.created_at, command.timeout_at,
        command.result, command.summary, command.error_code
    `;
    return rows[0] ?? null;
  });
  return command ? mapCommand(command) : null;
}

export async function completeBridgeCommand(
  token: string,
  commandIdInput: string,
  input: unknown,
) {
  const device = await authenticatedDevice(token);
  const commandId = UuidSchema.parse(commandIdInput);
  const parsed = CompleteBridgeCommandInputSchema.parse(input);
  const serialized = JSON.stringify(parsed.output ?? null);
  if (Buffer.byteLength(serialized) > maximumResultBytes) {
    throw new BridgeDataError('result_too_large');
  }
  const sql = getDatabase();
  const [bound] = await sql<
    { capability: string; arguments: unknown }[]
  >`select capability,arguments from allrice_bridge_commands
    where id=${commandId} and device_id=${device.id} and lease_token=${parsed.leaseToken}`;
  if (
    bound?.capability.startsWith('local.file.') &&
    parsed.status === 'succeeded'
  ) {
    const payload = LocalFilePayloadSchema.parse({
      capability: bound.capability,
      arguments: bound.arguments,
    });
    const output = LocalFileResultSchema.parse(parsed.output);
    if (!localFileResultMatchesPayload(payload, output))
      throw new BridgeDataError('idempotency_conflict');
    if (output.status === 'uploaded') {
      const [stored] =
        await sql`select id from allrice_storage_objects where id=${output.object!.objectId} and organization_id=${device.organization_id}
        and workspace_id=${device.workspace_id} and owner_id=${device.owner_id} and state='ready' and checksum=${output.file.checksum}
        and size_bytes=${output.file.sizeBytes} and media_type=${output.file.mediaType}`;
      if (!stored) throw new BridgeDataError('command_unavailable');
    }
  }
  const rows = await sql<CommandRow[]>`
    with live as materialized (
      select id as live_id from allrice_bridge_devices where id=${device.id}
        and revoked_at is null for share
    )
    update allrice_bridge_commands set
      status = ${parsed.status}, result = ${sql.json(toJsonValue(parsed.output ?? null))},
      summary = ${parsed.summary}, error_code = ${parsed.errorCode ?? null},
      completed_at = now(), updated_at = now()
    from live where id = ${commandId} and device_id = live.live_id
      and lease_token = ${parsed.leaseToken}
      and ((status in ('claimed', 'running') and timeout_at > now())
        or (capability like 'local.file.%' and status in ('claimed','running','unknown','canceled','expired')))
    returning id, device_id, folder_grant_id, capability, arguments, status,
      lease_token, created_at, timeout_at, result, summary, error_code
  `;
  const row = rows[0];
  if (!row) {
    // Late evidence is retained separately. A previous timeout/cancellation
    // remains a historical fact; acknowledging this receipt never re-enqueues
    // the command or lends its lease to another attempt.
    const receipt = toJsonValue({
      status: parsed.status,
      output: parsed.output ?? null,
      summary: parsed.summary,
      errorCode: parsed.errorCode ?? null,
    });
    const [late] = await sql<{ id: string }[]>`
      with live as materialized (
        select id as live_id from allrice_bridge_devices where id=${device.id}
          and revoked_at is null for share
      )
      update allrice_bridge_commands set
        late_receipt=${sql.json(receipt)},late_receipt_at=coalesce(late_receipt_at,clock_timestamp())
      from live where id=${commandId} and device_id=live.live_id and lease_token=${parsed.leaseToken}
        and capability not like 'local.file.%'
        and (status in ('expired','canceled','unknown') or (status in ('claimed','running') and timeout_at<=now()))
        and (late_receipt is null or late_receipt=${sql.json(receipt)})
      returning id`;
    if (late) return { status: parsed.status };
    // Durable command receipts may be redelivered after the response was lost.
    // Exact comparison cannot change a completed command or lend its lease.
    const [prior] = await sql<
      {
        status: string;
        result: unknown;
        summary: string;
        error_code: string | null;
      }[]
    >`
      select status,result,summary,error_code from allrice_bridge_commands where id=${commandId}
        and device_id=${device.id} and lease_token=${parsed.leaseToken}`;
    if (
      prior &&
      prior.status === parsed.status &&
      canonicalRuntimeBridgeJson(prior.result) ===
        canonicalRuntimeBridgeJson(parsed.output ?? null) &&
      prior.summary === parsed.summary &&
      prior.error_code === (parsed.errorCode ?? null)
    )
      return { status: prior.status };
    throw new BridgeDataError('lease_lost');
  }
  await audit({
    organizationId: device.organization_id,
    workspaceId: device.workspace_id,
    actorId: device.owner_id,
    action: 'bridge.command.complete',
    resourceType: 'bridge_command',
    resourceId: commandId,
    decision: parsed.status === 'succeeded' ? 'allowed' : 'denied',
    reason:
      parsed.errorCode ??
      (['local.fs.write', 'local.fs.mkdir'].includes(row.capability)
        ? 'local_managed_write_execution'
        : 'local_read_only_execution'),
    metadata: { deviceId: device.id, capability: row.capability },
  });
  return { status: row.status };
}

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function dispatchBridgeCommand(input: {
  context: ExecutionContext;
  payload: BridgeCommandPayload;
  idempotencyKey: string;
  timeoutMs?: number;
}) {
  const payload = BridgeCommandPayloadSchema.parse(input.payload);
  if (
    payload.capability === 'local.fs.write' ||
    payload.capability === 'local.fs.mkdir'
  )
    throw new BridgeDataError('command_unavailable');
  const workspaceId = input.context.workspaceId;
  if (!workspaceId) throw new BridgeDataError('device_offline');
  const ownerId = input.context.policySnapshot.subjectId;
  if (!input.idempotencyKey || input.idempotencyKey.length > 255)
    throw new BridgeDataError('idempotency_conflict');
  const timeoutMs = Math.min(
    Math.max(input.timeoutMs ?? 30_000, 5_000),
    60_000,
  );
  const sql = getDatabase();
  const [prior] = await sql<
    {
      id: string;
      device_id: string;
      grant_id: string;
      grant_label: string;
      workspace_id: string;
      owner_id: string;
      capability: BridgeCapability;
      arguments: unknown;
    }[]
  >`select c.id,c.device_id,c.folder_grant_id as grant_id,g.label as grant_label,
      c.workspace_id,c.owner_id,c.capability,c.arguments from allrice_bridge_commands c
      join allrice_bridge_folder_grants g on g.id=c.folder_grant_id
    where c.organization_id=${input.context.organizationId} and c.idempotency_key=${input.idempotencyKey}`;
  const assertSameCall = (command: {
    workspace_id: string;
    owner_id: string;
    capability: BridgeCapability;
    arguments: unknown;
  }) => {
    const old = BridgeCommandPayloadSchema.safeParse({
      capability: command.capability,
      arguments: command.arguments,
    });
    if (
      command.workspace_id !== workspaceId ||
      command.owner_id !== ownerId ||
      !old.success ||
      JSON.stringify(old.data) !== JSON.stringify(payload)
    )
      throw new BridgeDataError('idempotency_conflict');
  };
  if (prior) assertSameCall(prior);
  const targets = prior
    ? [prior]
    : await sql<{ device_id: string; grant_id: string; grant_label: string }[]>`
    select d.id as device_id, g.id as grant_id, g.label as grant_label
    from allrice_bridge_devices d
    join lateral (
      select id, label from allrice_bridge_folder_grants
      where device_id = d.id and revoked_at is null
      order by created_at desc limit 1
    ) g on true
    where d.organization_id = ${input.context.organizationId}
      and d.workspace_id = ${workspaceId} and d.owner_id = ${ownerId}
      and d.revoked_at is null
      and d.last_seen_at > now() - (${onlineWindowSeconds} * interval '1 second')
      and d.last_seen_at <= now()
      and ${payload.capability} = any(d.capabilities)
    order by d.last_seen_at desc limit 1
  `;
  let target = targets[0];
  if (!target) throw new BridgeDataError('device_offline');
  // Bounded survey cancellation/authority belongs to the governed operation port.
  if (payload.capability === 'local.fs.list' && payload.arguments.survey)
    throw new BridgeDataError('command_unavailable');
  if (payload.capability === 'local.file.derive')
    throw new BridgeDataError('command_unavailable');
  const rows = prior
    ? [prior]
    : await sql<
        {
          id: string;
          device_id: string;
          grant_id: string;
          workspace_id: string;
          owner_id: string;
          capability: BridgeCapability;
          arguments: unknown;
        }[]
      >`
    insert into allrice_bridge_commands (
      organization_id, workspace_id, owner_id, device_id, folder_grant_id,
      capability, arguments, idempotency_key, timeout_at
    ) values (
      ${input.context.organizationId}, ${workspaceId}, ${ownerId},
      ${target.device_id}, ${target.grant_id}, ${payload.capability},
      ${sql.json(toJsonValue(payload.arguments))}, ${input.idempotencyKey},
      now() + (${timeoutMs} * interval '1 millisecond')
    ) on conflict (organization_id, idempotency_key) do update set
      updated_at = allrice_bridge_commands.updated_at
    returning id,device_id,folder_grant_id as grant_id,workspace_id,owner_id,capability,arguments
  `;
  const recorded = rows[0]!;
  assertSameCall(recorded);
  if (
    !prior &&
    (recorded.device_id !== target.device_id ||
      recorded.grant_id !== target.grant_id)
  ) {
    // A concurrent delivery may already have bound this same call to another
    // device. Notify/read that original binding instead of selecting again.
    const [bound] = await sql<
      { device_id: string; grant_id: string; grant_label: string }[]
    >`
      select c.device_id,c.folder_grant_id as grant_id,g.label as grant_label from allrice_bridge_commands c
      join allrice_bridge_folder_grants g on g.id=c.folder_grant_id where c.id=${recorded.id}`;
    if (!bound) throw new BridgeDataError('command_unavailable');
    target = bound;
  }
  const commandId = rows[0]!.id;
  await sql`select pg_notify('allrice_bridge_commands', ${target.device_id})`;
  await audit({
    organizationId: input.context.organizationId,
    workspaceId,
    actorId: ownerId,
    action: 'bridge.command.enqueue',
    resourceType: 'bridge_command',
    resourceId: commandId,
    reason: 'tool_broker_authorized',
    metadata: { capability: payload.capability, deviceId: target.device_id },
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const commands = await sql<CommandRow[]>`
      select id, device_id, folder_grant_id, capability, arguments, status,
        lease_token, created_at, timeout_at, result, summary, error_code
      from allrice_bridge_commands where id = ${commandId}
    `;
    const command = commands[0];
    if (!command) throw new BridgeDataError('command_unavailable');
    if (command.status === 'succeeded') {
      return {
        output: command.result,
        summary: command.summary ?? `已在本地执行 ${command.capability}`,
        workspaceLabel: target.grant_label,
      };
    }
    if (
      command.status === 'failed' ||
      command.status === 'expired' ||
      command.status === 'canceled' ||
      command.status === 'unknown'
    ) {
      throw new BridgeCommandResultError(command.status, command.error_code);
    }
    await sleep(250);
  }
  await sql`
    update allrice_bridge_commands
    set status = 'expired', completed_at = now(), updated_at = now(),
      error_code = 'broker_wait_timeout'
    where id = ${commandId} and status in ('queued', 'claimed', 'running')
  `;
  throw new BridgeCommandResultError('unknown', 'broker_wait_timeout');
}
