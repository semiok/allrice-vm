import { encryptionKey, seal, unseal } from './mcp-credentials.ts';
import {
  installedMcpEndpoint,
  mcpDeploymentAllows,
  mcpDeploymentConfigured,
} from './mcp-installation.ts';
import {
  githubMcpOAuthReady,
  readGithubMcpOAuthClient,
} from './platform-mcp-settings.ts';
import { MCP_APPS } from '@allrice/contracts';
import { isPlatformAdmin } from './platform-authority.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import type postgres from 'postgres';
import {
  CreateMcpConnectionInputSchema,
  FrozenMcpToolSchema,
  McpBearerSchema,
  McpConnectionSchema,
  McpDiscoveredToolSchema,
  McpEndpointSchema,
  McpError,
  McpGrantInputSchema,
  McpScopeSchema,
  UuidSchema,
  type FrozenMcpTool,
  type McpDiscoveredTool,
  type McpScope,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import {
  tenantManagementScope,
  checkTenantManagement,
  type TenantManagementOptions,
} from './tenant-management-scope.ts';
import { connectorInputDigest } from './capabilities/connector-broker.ts';
import { mcpEmployeeEligibility } from './mcp-employee-eligibility.ts';

type Database = ReturnType<typeof postgres>;
type Tx = postgres.TransactionSql;
type ConnectionRow = {
  id: string;
  definition_id: string;
  organization_id: string;
  workspace_id: string;
  name: string;
  endpoint: string;
  revision: number;
  enabled: boolean;
  credential_reference: string;
  credential_envelope: unknown;
  managed_by: string | null;
  auth_kind: 'none' | 'bearer';
  client_kind: 'sdk' | 'dsh';
  disconnected: boolean;
  removed: boolean;
  member_revision: number;
  oauth_envelope: unknown;
  oauth_stage:
    'none' | 'preparing' | 'redirect' | 'exchanging' | 'connected' | 'error';
  discovery_state: 'idle' | 'queued' | 'running' | 'ready' | 'error';
  discovery_code: string | null;
  checked_at: Date | null;
};
type ToolRow = {
  id: string;
  digest: string;
  definition: McpDiscoveredTool;
  available: boolean;
  allowed: boolean;
  grant_revision: number;
  risk: FrozenMcpTool['risk'];
};
type PublicConnectionRow = Omit<
  ConnectionRow,
  | 'organization_id'
  | 'credential_envelope'
  | 'client_kind'
  | 'member_revision'
  | 'oauth_envelope'
>;

export class GithubMcpOAuthUnavailable extends Error {}

export const mcpConnectionPageSize = 32;

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
function workspaceAdminScope(
  context: RequestContext,
  workspaceInput: string,
): McpScope {
  const workspaceId = UuidSchema.parse(workspaceInput);
  if (
    context.actor.type !== 'user' ||
    !context.memberships.some(
      (m) =>
        m.active &&
        m.userId === context.actor.id &&
        m.organizationId === context.organizationId &&
        (m.workspaceId === null || m.workspaceId === workspaceId) &&
        ['admin', 'member'].includes(m.role),
    )
  )
    throw new McpError('MCP_DENIED');
  return McpScopeSchema.parse({
    organizationId: context.organizationId,
    workspaceId,
    actorId: context.actor.id,
  });
}
function workspaceMemberQuery(
  tx: Database | Tx,
  scope: McpScope,
  lock: boolean,
  loginSessionId?: string,
) {
  const session = loginSessionId
    ? tx`join allrice_sessions s on s.id=${loginSessionId} and s.user_id=u.id
        and s.revoked_at is null and s.expires_at>clock_timestamp()`
    : tx``;
  return tx`select m.id from allrice_memberships m join allrice_users u on u.id=m.user_id
    join allrice_organizations o on o.id=m.organization_id join allrice_workspaces w on w.id=${scope.workspaceId} and w.organization_id=o.id
    ${session}
    where m.organization_id=${scope.organizationId} and m.user_id=${scope.actorId} and m.active and m.role in ('admin','member')
    and (m.workspace_id is null or m.workspace_id=${scope.workspaceId}) and u.status='active' and o.archived_at is null and w.archived_at is null
    ${lock ? tx`for share of m,u,o,w${loginSessionId ? tx`,s` : tx``}` : tx``}`;
}

async function workspaceCurrentAdmin(
  tx: Database | Tx,
  scope: McpScope,
  member = false,
  lock = true,
  loginSessionId?: string,
) {
  const [row] = await workspaceMemberQuery(tx, scope, lock, loginSessionId);
  if (
    !row ||
    (!member &&
      !(await isPlatformAdmin(
        { actor: { type: 'user', id: scope.actorId } },
        tx,
      )))
  )
    throw new McpError('MCP_DENIED');
}
/** Recheck the frozen catalog before presenting it to the model. This read
 * projects original descriptors and cannot create or refresh authorizations. */
export async function readAuthorizedMcpToolCatalog(
  input: {
    scope: McpScope;
    employeeAssignmentId: string;
    employeeVersionId: string;
    frozenTools: readonly FrozenMcpTool[];
  },
  database?: Database,
): Promise<FrozenMcpTool[]> {
  if (!input.frozenTools.length || !mcpDeploymentConfigured()) return [];
  const scope = McpScopeSchema.parse(input.scope);
  const pins = input.frozenTools.flatMap((tool, ordinal) => {
    const authorization = tool.employeeAuthorization;
    if (authorization?.employeeVersionId !== input.employeeVersionId) return [];
    return [
      {
        ordinal,
        connection_id: tool.connectionId,
        connection_revision: tool.connectionRevision,
        member_revision: tool.memberRevision ?? 0,
        credential_reference: tool.credentialReference,
        tool_name: tool.name,
        tool_revision_id: tool.toolRevisionId,
        grant_revision: tool.grantRevision,
        risk: tool.risk,
        digest: tool.digest,
        employee_id: authorization.employeeId,
        authorization_id: authorization.id,
        authorization_revision: authorization.revision,
      },
    ];
  });
  if (!pins.length) return [];
  const sql = database ?? getDatabase();
  const rows = await sql<{ ordinal: number }[]>`
    select p.ordinal from jsonb_to_recordset(${sql.json(pins)}) as p(
      ordinal integer, connection_id uuid, connection_revision integer,
      member_revision integer, credential_reference text, tool_name text,
      tool_revision_id uuid, grant_revision integer, risk text, digest text,
      employee_id uuid, authorization_id uuid, authorization_revision integer
    )
    join allrice_mcp_binding_config c on c.binding_id=p.connection_id
      and c.organization_id=${scope.organizationId} and c.workspace_id=${scope.workspaceId}
      and c.revision=p.connection_revision and c.transport='streamable_http'
    join allrice_connector_bindings b on b.id=c.binding_id
      and b.organization_id=c.organization_id and b.workspace_id=c.workspace_id
      and b.enabled and b.identity_mode='service' and b.credential_reference=p.credential_reference
    join allrice_connector_definitions d on d.id=b.connector_id and d.enabled
    left join allrice_mcp_member_connections m on m.binding_id=c.binding_id and m.user_id=${scope.actorId}
    join allrice_mcp_tool_grants g on g.binding_id=c.binding_id
      and g.organization_id=c.organization_id and g.workspace_id=c.workspace_id
      and g.tool_name=p.tool_name and g.grant_revision=p.grant_revision and g.risk=p.risk
      and g.revision_id=p.tool_revision_id and g.available and g.allowed
    join allrice_mcp_tool_revisions r on r.id=g.revision_id and r.binding_id=c.binding_id and r.digest=p.digest
    join allrice_employee_mcp_bindings a on a.id=p.authorization_id
      and a.organization_id=c.organization_id and a.workspace_id=c.workspace_id
      and a.connector_binding_id=c.binding_id and a.employee_id=p.employee_id
      and a.employee_version_id=${input.employeeVersionId}
      and a.grant_revision=p.authorization_revision and a.enabled
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id and e.status='active'
    join allrice_employee_assignments assignment on assignment.id=${input.employeeAssignmentId}
      and assignment.organization_id=a.organization_id and assignment.workspace_id=a.workspace_id
      and assignment.employee_id=a.employee_id and assignment.user_id=${scope.actorId} and assignment.active
    where (c.managed_by is null or c.managed_by=${scope.actorId})
      and (c.managed_by is null or assignment.employee_version_id=${input.employeeVersionId})
      and m.connected is distinct from false and coalesce(m.revision,0)=p.member_revision
      and ${installedMcpEndpoint(sql, sql`c.endpoint`)}
      and exists(${workspaceMemberQuery(sql, scope, false)})
  `;
  const allowed = new Set(rows.map(({ ordinal }) => ordinal));
  return input.frozenTools.filter((_, ordinal) => allowed.has(ordinal));
}

/** Managed tools may be discovered during a Run. Project only its requested
 * connections and keep the lazy employee binding write on the execution path. */
export async function readManagedMcpModelTools(
  input: {
    scope: McpScope;
    employeeAssignmentId: string;
    employeeVersionId: string;
    connectionIds: readonly string[];
  },
  sql: Database = getDatabase(),
) {
  if (!input.connectionIds.length || !mcpDeploymentConfigured()) return [];
  const scope = McpScopeSchema.parse(input.scope);
  const [version] = await sql<
    { manifest: unknown }[]
  >`select manifest from allrice_employee_versions
    where id=${input.employeeVersionId} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}`;
  if (!version || mcpEmployeeEligibility(version.manifest).length) return [];
  const rows = await sql<
    {
      connection_id: string;
      definition: McpDiscoveredTool;
      risk: FrozenMcpTool['risk'];
    }[]
  >`
    select c.binding_id as connection_id,r.definition,g.risk
    from allrice_mcp_binding_config c
    join allrice_connector_bindings b on b.id=c.binding_id
      and b.organization_id=c.organization_id and b.workspace_id=c.workspace_id
      and b.enabled and b.identity_mode='service'
    join allrice_connector_definitions d on d.id=b.connector_id and d.enabled
    join allrice_mcp_tool_grants g on g.binding_id=c.binding_id and g.available and g.allowed
    join allrice_mcp_tool_revisions r on r.id=g.revision_id and r.binding_id=c.binding_id
    join allrice_employee_assignments assignment on assignment.id=${input.employeeAssignmentId}
      and assignment.organization_id=c.organization_id and assignment.workspace_id=c.workspace_id
      and assignment.employee_version_id=${input.employeeVersionId}
      and assignment.active and assignment.user_id=${scope.actorId}
    join allrice_employees e on e.id=assignment.employee_id and e.status='active'
    left join allrice_employee_mcp_bindings a on a.connector_binding_id=c.binding_id
      and a.employee_id=e.id and a.employee_version_id=assignment.employee_version_id
    where c.organization_id=${scope.organizationId} and c.workspace_id=${scope.workspaceId}
      and c.managed_by=${scope.actorId} and c.binding_id=any(${input.connectionIds}::uuid[])
      and c.transport='streamable_http' and c.discovery_state='ready'
      and a.enabled is distinct from false
      and not exists(select 1 from allrice_mcp_member_connections m
        where m.binding_id=c.binding_id and m.user_id=${scope.actorId} and not m.connected)
      and ${installedMcpEndpoint(sql, sql`c.endpoint`)}
      and exists(${workspaceMemberQuery(sql, scope, false)})
    order by c.binding_id,g.tool_name limit 2049`;
  // Managed connections are bounded at 16 per member, with 128 tools each.
  if (rows.length > 2048) throw new McpError('MCP_LIMIT');
  return rows.map(({ connection_id: connectionId, definition, risk }) => ({
    ...definition,
    connectionId,
    risk,
  }));
}

/** Model-facing connection identity, including applications still awaiting login. */
export async function readMcpModelConnections(
  input: { scope: McpScope; connectionIds: readonly string[] },
  sql: Database = getDatabase(),
) {
  if (!input.connectionIds.length || !mcpDeploymentConfigured()) return [];
  const scope = McpScopeSchema.parse(input.scope);
  return sql<{ id: string; name: string; endpoint: string }[]>`
    select c.binding_id as id,d.name,c.endpoint
    from allrice_mcp_binding_config c
    join allrice_connector_bindings b on b.id=c.binding_id
      and b.organization_id=c.organization_id and b.workspace_id=c.workspace_id
      and b.enabled and b.identity_mode='service'
    join allrice_connector_definitions d on d.id=b.connector_id and d.enabled
    where c.organization_id=${scope.organizationId} and c.workspace_id=${scope.workspaceId}
      and c.binding_id=any(${input.connectionIds}::uuid[]) and c.transport='streamable_http'
      and (c.managed_by is null or c.managed_by=${scope.actorId})
      and not exists(select 1 from allrice_mcp_member_connections m
        where m.binding_id=c.binding_id and m.user_id=${scope.actorId} and not m.connected)
      and ${installedMcpEndpoint(sql, sql`c.endpoint`)}
      and exists(${workspaceMemberQuery(sql, scope, false)})
    order by c.binding_id`;
}

function aad(scope: McpScope, bindingId: string, revision: number) {
  return Buffer.from(
    `${scope.organizationId}:${scope.workspaceId}:${bindingId}:${revision}`,
  );
}
async function workspaceAudit(
  tx: Tx,
  scope: McpScope,
  bindingId: string,
  action: string,
  metadata: Record<string, string | number | boolean> = {},
) {
  await tx`insert into allrice_audit_events (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata) values (${scope.organizationId},${scope.workspaceId},${scope.actorId},${action},'connector_binding',${bindingId},'recorded','tenant_mcp_governance',${tx.json(metadata)})`;
}

export interface McpDiscoveryLease {
  connectionId: string;
  revision: number;
  token: string;
  scope: McpScope;
  endpoint: string;
  credentialReference: string;
  clientKind: 'sdk' | 'dsh';
}
export interface McpOAuthSession {
  state: string;
  redirectUrl: string;
  /** Original authenticated tenant callback, used only by the GitHub relay. */
  returnUrl?: string;
  /** UI navigation hint only; normal session reads still enforce access. */
  returnSessionId?: string;
  preset?: 'github';
  clientInformation?: Record<string, unknown>;
  tokens?: Record<string, unknown>;
  discovery?: Record<string, unknown>;
  verifier?: string;
  authorizationUrl?: string;
  authorizationCode?: string;
}
/** No call execution claim is provided here. Runtime policy + operation ledger
 * own approval, dispatch and uncertainty. This adapter only authenticates the
 * frozen connector/tool authorization immediately before network access. */
export function createMcpStore(
  options: {
    database?: Database;
    credentialKey?: string;
    administration?: TenantManagementOptions;
    memberManaged?: boolean;
    /** Cookie-authenticated browser callers carry a login; Run callers do not. */
    browserLoginSessionId?: string;
  } = {},
) {
  const db = () => options.database ?? getDatabase();
  const adminScope = (context: RequestContext, workspaceId: string) =>
    options.administration
      ? tenantManagementScope(context, workspaceId, options.administration)
      : workspaceAdminScope(context, workspaceId);
  const currentAdmin = (tx: Database | Tx, scope: McpScope, lock = true) =>
    options.administration
      ? checkTenantManagement(tx, options.administration, scope, lock)
      : workspaceCurrentAdmin(
          tx,
          scope,
          options.memberManaged,
          lock,
          options.browserLoginSessionId,
        );
  const currentMember = (tx: Database | Tx, scope: McpScope, lock = true) =>
    workspaceCurrentAdmin(tx, scope, true, lock, options.browserLoginSessionId);
  const audit = (
    tx: Tx,
    scope: McpScope,
    id: string,
    action: string,
    metadata: Record<string, string | number | boolean> = {},
  ) =>
    workspaceAudit(tx, scope, id, action, {
      ...metadata,
      ...(options.administration
        ? {
            targetUserId: options.administration.subjectId,
            managementReason: options.administration.reason,
            platformIssuer: scope.actorId,
            affectedScope: 'workspace_service_connection',
          }
        : {}),
    });
  const key = () =>
    encryptionKey(
      options.credentialKey ?? process.env.ALLRICE_MCP_CREDENTIAL_KEY,
    );
  async function read(
    scope: McpScope,
    bindingId: string,
    tx: Database | Tx = db(),
  ) {
    const [row] = await tx<
      ConnectionRow[]
    >`select b.id,b.connector_id as definition_id,b.organization_id,b.workspace_id,d.name,c.endpoint,c.revision,c.managed_by,c.auth_kind,c.client_kind,c.oauth_envelope,c.oauth_stage,exists(select 1 from allrice_mcp_member_connections x where x.binding_id=c.binding_id and x.user_id=${scope.actorId} and not x.connected) as disconnected,exists(select 1 from allrice_mcp_member_connections x where x.binding_id=c.binding_id and x.user_id=${scope.actorId} and x.removed) as removed,coalesce((select x.revision from allrice_mcp_member_connections x where x.binding_id=c.binding_id and x.user_id=${scope.actorId}),0) as member_revision,(b.enabled and d.enabled) as enabled,b.credential_reference,c.credential_envelope,c.discovery_state,c.discovery_code,c.checked_at from allrice_mcp_binding_config c join allrice_connector_bindings b on b.id=c.binding_id join allrice_connector_definitions d on d.id=b.connector_id where c.transport='streamable_http' and b.id=${UuidSchema.parse(bindingId)} and b.organization_id=${scope.organizationId} and b.workspace_id=${scope.workspaceId}`;
    if (!row || (row.managed_by !== null && row.managed_by !== scope.actorId))
      throw new McpError('MCP_DENIED');
    return row;
  }
  async function tools(
    scope: McpScope,
    bindingId: string,
    tx: Database | Tx = db(),
  ) {
    return tx<
      ToolRow[]
    >`select r.id,r.digest,r.definition,g.available,g.allowed,g.grant_revision,g.risk from allrice_mcp_tool_grants g join allrice_mcp_tool_revisions r on r.id=g.revision_id where g.binding_id=${bindingId} and g.organization_id=${scope.organizationId} and g.workspace_id=${scope.workspaceId} order by g.tool_name`;
  }
  async function lockConnection(scope: McpScope, bindingId: string, tx: Tx) {
    const [row] =
      await tx`select binding_id from allrice_mcp_binding_config where binding_id=${UuidSchema.parse(bindingId)} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} for update`;
    if (!row) throw new McpError('MCP_DENIED');
  }
  async function writeConnection(
    scope: McpScope,
    write: (tx: Tx) => Promise<void>,
  ) {
    await db().begin(async (tx) => {
      await write(tx);
      if (!options.browserLoginSessionId) return;
      // The scoped writer holds the session SHARE lock. The login may still
      // expire during a later row-lock wait, so check before committing.
      const [live] = await tx`select id from allrice_sessions
        where id=${options.browserLoginSessionId} and user_id=${scope.actorId}
          and revoked_at is null and expires_at>clock_timestamp()`;
      if (!live) throw new McpError('MCP_DENIED');
    });
  }
  async function publicConnection(scope: McpScope, bindingId: string) {
    if (options.browserLoginSessionId) {
      const [connection] = await readPublicConnections(scope, {
        login: options.browserLoginSessionId,
        bindingId: UuidSchema.parse(bindingId),
      });
      if (!connection) throw new McpError('MCP_DENIED');
      return connection;
    }
    const row = await read(scope, bindingId);
    const entries = await tools(scope, bindingId);
    return projectConnection(row, entries);
  }
  function projectConnection(row: PublicConnectionRow, entries: ToolRow[]) {
    return McpConnectionSchema.parse({
      id: row.id,
      definitionId: row.definition_id,
      workspaceId: row.workspace_id,
      name: row.name,
      endpoint: row.endpoint,
      enabled: row.enabled,
      revision: row.revision,
      credentialConfigured:
        row.auth_kind === 'bearer' || row.oauth_stage === 'connected',
      managed: row.managed_by !== null,
      shared: row.managed_by === null,
      disconnected: row.disconnected,
      removed: row.removed,
      loginState: row.oauth_stage,
      credentialReference: row.credential_reference,
      discoveryState: row.discovery_state,
      discoveryCode: row.discovery_code,
      checkedAt: row.checked_at?.toISOString() ?? null,
      tools: entries.map((t) => ({
        ...t.definition,
        revisionId: t.id,
        digest: t.digest,
        available: t.available,
        allowed: t.allowed,
        grantRevision: t.grant_revision,
        risk: t.risk,
      })),
    });
  }
  async function readPublicConnections(
    scope: McpScope,
    {
      login,
      bindingId,
      installedOnly = !bindingId,
      page,
    }: {
      login?: string | undefined;
      bindingId?: string;
      installedOnly?: boolean;
      page?: { afterId: string | null; selectedId: string | null } | undefined;
    },
  ) {
    const sql = db();
    const allowed =
      login || (bindingId && installedOnly)
        ? sql`exists(${workspaceMemberQuery(sql, scope, false, login)})`
        : sql`true`;
    type Listed = (PublicConnectionRow & { tools: ToolRow[] }) | { id: null };
    const rows = await sql<(Listed & { allowed: boolean })[]>`
      with authorized as (select ${allowed} as allowed), visible as (
        select b.id,b.connector_id as definition_id,b.workspace_id,d.name,
          c.endpoint,c.revision,c.managed_by,c.auth_kind,c.oauth_stage,
          coalesce(not m.connected,false) as disconnected,
          coalesce(m.removed,false) as removed,
          (b.enabled and d.enabled) as enabled,b.credential_reference,
          c.discovery_state,c.discovery_code,c.checked_at
        from allrice_mcp_binding_config c
        join allrice_connector_bindings b on b.id=c.binding_id
          and b.organization_id=c.organization_id and b.workspace_id=c.workspace_id
        join allrice_connector_definitions d on d.id=b.connector_id
        left join allrice_mcp_member_connections m on m.binding_id=c.binding_id
          and m.user_id=${scope.actorId}
        where c.transport='streamable_http' and c.organization_id=${scope.organizationId}
          and c.workspace_id=${scope.workspaceId}
          and (c.managed_by is null or c.managed_by=${scope.actorId})
          and (select allowed from authorized)
          ${
            installedOnly
              ? sql`and ${installedMcpEndpoint(sql, sql`c.endpoint`)}`
              : sql``
          }
          ${bindingId ? sql`and c.binding_id=${bindingId}` : sql``}
          ${
            page
              ? sql`and (${page.afterId}::uuid is null or c.binding_id>${page.afterId})
            and (c.binding_id=${page.selectedId}
              or (not coalesce(m.removed,false) and (c.managed_by is not null or (b.enabled and d.enabled))))
            order by c.binding_id limit ${mcpConnectionPageSize + 1}`
              : sql``
          }
      ), exposed as (
        select g.binding_id,jsonb_agg(jsonb_build_object(
          'id',r.id,'digest',r.digest,'definition',r.definition,
          'available',g.available,'allowed',g.allowed,
          'grant_revision',g.grant_revision,'risk',g.risk
        ) order by g.tool_name) as tools
        from visible v
        join allrice_mcp_tool_grants g on g.binding_id=v.id
          and g.organization_id=${scope.organizationId} and g.workspace_id=${scope.workspaceId}
        join allrice_mcp_tool_revisions r on r.id=g.revision_id
        group by g.binding_id
      )
      select a.allowed,v.*,coalesce(e.tools,'[]'::jsonb) as tools
      from authorized a left join visible v on a.allowed left join exposed e on e.binding_id=v.id
      order by v.id
    `;
    if (!rows[0]?.allowed) throw new McpError('MCP_DENIED');
    return rows.flatMap((row) =>
      row.id === null ? [] : [projectConnection(row, row.tools)],
    );
  }
  async function assertAuthorized(
    scopeInput: McpScope,
    frozenInput: FrozenMcpTool,
  ) {
    const scope = McpScopeSchema.parse(scopeInput);
    const frozen = FrozenMcpToolSchema.parse(frozenInput);
    const connection = await read(scope, frozen.connectionId);
    const current = (await tools(scope, frozen.connectionId)).find(
      (t) => t.id === frozen.toolRevisionId,
    );
    const declared = {
      name: frozen.name,
      description: frozen.description,
      inputSchema: frozen.inputSchema,
      outputSchema: frozen.outputSchema,
    };
    if (
      !connection.enabled ||
      !mcpDeploymentAllows(connection.endpoint) ||
      connection.disconnected ||
      connection.member_revision !== (frozen.memberRevision ?? 0) ||
      connection.revision !== frozen.connectionRevision ||
      connection.credential_reference !== frozen.credentialReference ||
      !current?.available ||
      !current.allowed ||
      current.grant_revision !== frozen.grantRevision ||
      current.risk !== frozen.risk ||
      current.digest !== frozen.digest ||
      connectorInputDigest(current.definition) !== frozen.digest ||
      connectorInputDigest(declared) !== frozen.digest
    )
      throw new McpError('MCP_DENIED');
    return {
      endpoint: connection.endpoint,
      clientKind: connection.client_kind,
      credentialReference: connection.credential_reference,
    };
  }
  return {
    async create(
      context: RequestContext,
      input: unknown,
      { requireGithubOAuth = false } = {},
    ) {
      const creation = CreateMcpConnectionInputSchema.parse(input);
      const url = new URL(creation.endpoint);
      const endpoint = McpEndpointSchema.parse(url.href);
      if (!mcpDeploymentAllows(endpoint)) throw new McpError('MCP_UNAVAILABLE');
      const scope = adminScope(context, creation.workspaceId);
      const bindingId = randomUUID();
      const definitionId = randomUUID();
      const reference = `mcp:${bindingId}:r1`;
      const encrypted = creation.bearerToken
        ? seal(creation.bearerToken, key(), aad(scope, bindingId, 1))
        : {};
      let existingId: string | undefined;
      await writeConnection(scope, async (tx) => {
        if (options.browserLoginSessionId && options.memberManaged)
          await tx`select id from allrice_organizations where id=${scope.organizationId} for share`;
        await tx`select id from allrice_workspaces where id=${scope.workspaceId} and organization_id=${scope.organizationId} for update`;
        await currentAdmin(tx, scope);
        if (requireGithubOAuth && !(await githubMcpOAuthReady(tx)))
          throw new GithubMcpOAuthUnavailable();
        if (options.memberManaged) {
          const previousEndpoints = [endpoint, creation.endpoint];
          const unicodeHost = domainToUnicode(url.hostname);
          if (unicodeHost && unicodeHost !== url.hostname) {
            const unicodeEndpoint = `https://${unicodeHost}${url.pathname}`;
            if (new URL(unicodeEndpoint).href === endpoint)
              previousEndpoints.push(unicodeEndpoint);
          }
          const [existing] = await tx<
            { binding_id: string; endpoint: string }[]
          >`select binding_id,endpoint from allrice_mcp_binding_config where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} and managed_by=${scope.actorId}
            and endpoint=any(${previousEndpoints}::text[])
            order by (endpoint=${creation.endpoint} and ${mcpDeploymentAllows(creation.endpoint)}) desc,
              (endpoint=${endpoint}) desc limit 1`;
          if (existing) {
            existingId = existing.binding_id;
            if (!mcpDeploymentAllows(existing.endpoint)) {
              // Exact URL round-trip under the existing owner and workspace lock.
              // Preserve credentials, grants and receipts when adopting the spelling.
              await tx`update allrice_mcp_binding_config set endpoint=${endpoint}
                where binding_id=${existingId}`;
              await tx`update allrice_connector_bindings
                set resource_scope=jsonb_set(resource_scope,'{endpoint}',to_jsonb(${endpoint}::text))
                where id=${existingId}`;
              await audit(
                tx,
                scope,
                existingId,
                'mcp.connection.endpoint_canonicalize',
              );
            }
            return;
          }
        }
        const [count] = await tx<
          { count: number }[]
        >`select count(*)::integer as count from allrice_mcp_binding_config c join allrice_connector_bindings b on b.id=c.binding_id where c.organization_id=${scope.organizationId} and c.workspace_id=${scope.workspaceId} and b.enabled and ((${options.memberManaged ?? false} and c.managed_by=${scope.actorId}) or (${!options.memberManaged} and c.managed_by is null)) and not exists(select 1 from allrice_mcp_member_connections x where x.binding_id=c.binding_id and x.user_id=${scope.actorId} and x.removed)`;
        if ((count?.count ?? 0) >= 16) throw new McpError('MCP_LIMIT');
        await tx`insert into allrice_connector_definitions(id,organization_id,workspace_id,connector_key,name,description,capabilities,input_schema,risk,identity_modes,resource_scopes,created_by) values (${definitionId},${scope.organizationId},${scope.workspaceId},${`mcp.${bindingId}`},${creation.name},'Tenant-governed MCP tools',${tx.json(['network:outbound', 'secret:use'])},${tx.json({})},'write',${tx.json(['service'])},${tx.json(['workspace'])},${scope.actorId})`;
        await tx`insert into allrice_connector_bindings(id,organization_id,workspace_id,connector_id,identity_mode,user_id,credential_reference,resource_scope,created_by) values (${bindingId},${scope.organizationId},${scope.workspaceId},${definitionId},'service',null,${reference},${tx.json({ endpoint, transport: 'streamable-http', protocol: '2025-11-25' })},${scope.actorId})`;
        await tx`insert into allrice_mcp_binding_config(binding_id,organization_id,workspace_id,endpoint,credential_envelope,managed_by,auth_kind,client_kind,discovery_state) values (${bindingId},${scope.organizationId},${scope.workspaceId},${endpoint},${tx.json(encrypted)},${options.memberManaged ? scope.actorId : null},${creation.bearerToken ? 'bearer' : 'none'},${options.memberManaged ? 'dsh' : 'sdk'},${options.memberManaged ? 'queued' : 'idle'})`;
        await audit(tx, scope, bindingId, 'mcp.connection.create');
      });
      return publicConnection(scope, existingId ?? bindingId);
    },
    async list(
      context: RequestContext,
      workspaceId: string,
      page?: { afterId: string | null; selectedId: string | null },
    ) {
      const scope = adminScope(context, workspaceId);
      const login =
        options.memberManaged && !options.administration
          ? options.browserLoginSessionId
          : undefined;
      if (!login) await currentAdmin(db(), scope, false);
      return readPublicConnections(scope, { login, page });
    },
    async rotate(
      context: RequestContext,
      input: { workspaceId: string; connectionId: string; bearerToken: string },
    ) {
      const scope = adminScope(context, input.workspaceId);
      const token = McpBearerSchema.parse(input.bearerToken);
      await writeConnection(scope, async (tx) => {
        await currentAdmin(tx, scope);
        await lockConnection(scope, input.connectionId, tx);
        const row = await read(scope, input.connectionId, tx);
        if (options.memberManaged && row.managed_by !== scope.actorId)
          throw new McpError('MCP_DENIED');
        if (
          !row.enabled ||
          row.disconnected ||
          !mcpDeploymentAllows(row.endpoint)
        )
          throw new McpError('MCP_DENIED');
        const revision = row.revision + 1;
        await tx`update allrice_mcp_binding_config set revision=${revision},auth_kind='bearer',oauth_envelope=null,oauth_stage='none',oauth_state_hash=null,oauth_expires_at=null,credential_envelope=${tx.json(seal(token, key(), aad(scope, row.id, revision)))},discovery_state=${options.memberManaged ? 'queued' : 'idle'},discovery_code=null,discovery_owner=null,discovery_token_hash=null,discovery_lease_expires_at=null where binding_id=${row.id}`;
        await tx`update allrice_connector_bindings set credential_reference=${`mcp:${row.id}:r${revision}`},updated_at=now() where id=${row.id}`;
        await tx`update allrice_mcp_tool_grants set allowed=false,grant_revision=grant_revision+1 where binding_id=${row.id}`;
        await audit(tx, scope, row.id, 'mcp.credential.rotate', { revision });
      });
      return publicConnection(scope, input.connectionId);
    },
    async revoke(
      context: RequestContext,
      input: { workspaceId: string; connectionId: string },
    ) {
      const scope = adminScope(context, input.workspaceId);
      await writeConnection(scope, async (tx) => {
        await currentAdmin(tx, scope);
        await lockConnection(scope, input.connectionId, tx);
        const row = await read(scope, input.connectionId, tx);
        if (options.memberManaged) throw new McpError('MCP_DENIED');
        await tx`update allrice_connector_bindings set enabled=false,updated_at=now() where id=${row.id}`;
        await tx`update allrice_mcp_binding_config set revision=revision+1,discovery_state='idle',discovery_owner=null,discovery_token_hash=null,discovery_lease_expires_at=null where binding_id=${row.id}`;
        await tx`update allrice_mcp_tool_grants set allowed=false,grant_revision=grant_revision+1 where binding_id=${row.id}`;
        await audit(tx, scope, row.id, 'mcp.connection.revoke');
      });
      return publicConnection(scope, input.connectionId);
    },
    async queueDiscovery(
      context: RequestContext,
      input: { workspaceId: string; connectionId: string },
    ) {
      const scope = adminScope(context, input.workspaceId);
      await writeConnection(scope, async (tx) => {
        await currentAdmin(tx, scope);
        await lockConnection(scope, input.connectionId, tx);
        const row = await read(scope, input.connectionId, tx);
        if (options.memberManaged && row.managed_by !== scope.actorId)
          throw new McpError('MCP_DENIED');
        if (
          !row.enabled ||
          row.disconnected ||
          !mcpDeploymentAllows(row.endpoint)
        )
          throw new McpError('MCP_DENIED');
        const result =
          await tx`update allrice_mcp_binding_config set discovery_state='queued',discovery_code=null where binding_id=${row.id} and (discovery_state <> 'running' or discovery_lease_expires_at < clock_timestamp()) returning binding_id`;
        if (!result.length) throw new McpError('MCP_UNAVAILABLE');
        await audit(tx, scope, row.id, 'mcp.discovery.queue');
      });
      return publicConnection(scope, input.connectionId);
    },
    async claimDiscovery(workerId: string): Promise<McpDiscoveryLease | null> {
      UuidSchema.parse(workerId);
      if (!mcpDeploymentConfigured()) return null;
      const token = randomBytes(32).toString('hex');
      return db().begin(async (tx) => {
        const [row] = await tx<
          {
            binding_id: string;
            organization_id: string;
            workspace_id: string;
            revision: number;
            endpoint: string;
            created_by: string;
            credential_reference: string;
            client_kind: 'sdk' | 'dsh';
          }[]
        >`select c.binding_id,c.organization_id,c.workspace_id,c.revision,c.endpoint,c.client_kind,b.created_by,b.credential_reference from allrice_mcp_binding_config c join allrice_connector_bindings b on b.id=c.binding_id join allrice_connector_definitions d on d.id=b.connector_id where c.transport='streamable_http' and b.enabled and d.enabled
          and ${installedMcpEndpoint(tx, tx`c.endpoint`)}
          and (c.discovery_state='queued' or (c.discovery_state='running' and c.discovery_lease_expires_at < clock_timestamp())) order by c.binding_id for update of c skip locked limit 1`;
        if (!row) return null;
        await tx`update allrice_mcp_binding_config set discovery_state='running',discovery_owner=${workerId},discovery_token_hash=${hash(token)},discovery_lease_expires_at=clock_timestamp()+interval '60 seconds' where binding_id=${row.binding_id}`;
        return {
          connectionId: row.binding_id,
          revision: row.revision,
          token,
          scope: {
            organizationId: row.organization_id,
            workspaceId: row.workspace_id,
            actorId: row.created_by,
          },
          endpoint: row.endpoint,
          credentialReference: row.credential_reference,
          clientKind: row.client_kind,
        };
      });
    },
    async discoveryCredential(lease: McpDiscoveryLease) {
      const row = await read(lease.scope, lease.connectionId);
      if (!mcpDeploymentAllows(row.endpoint) || row.endpoint !== lease.endpoint)
        throw new McpError('MCP_DISCOVERY_STALE');
      if (row.managed_by) await workspaceCurrentAdmin(db(), lease.scope, true);
      const [valid] =
        await db()`select binding_id from allrice_mcp_binding_config where binding_id=${lease.connectionId} and revision=${lease.revision} and discovery_state='running' and discovery_token_hash=${hash(lease.token)} and discovery_lease_expires_at > clock_timestamp()`;
      if (!valid || !row.enabled || row.disconnected)
        throw new McpError('MCP_DISCOVERY_STALE');
      if (row.auth_kind === 'none') return null;
      return unseal(
        row.credential_envelope,
        key(),
        aad(lease.scope, row.id, row.revision),
      );
    },
    async completeDiscovery(
      lease: McpDiscoveryLease,
      result:
        | { tools: McpDiscoveredTool[] }
        | { errorCode: 'MCP_DISCOVERY_FAILED' | 'MCP_AUTH_REQUIRED' },
    ) {
      const discovered =
        'tools' in result
          ? McpDiscoveredToolSchema.array().max(128).parse(result.tools)
          : null;
      if (
        discovered &&
        new Set(discovered.map((t) => t.name)).size !== discovered.length
      )
        throw new McpError('MCP_INVALID_SCHEMA');
      await db().begin(async (tx) => {
        const [valid] = await tx<
          { binding_id: string; managed_by: string | null; endpoint: string }[]
        >`select c.binding_id,c.managed_by,c.endpoint from allrice_mcp_binding_config c join allrice_connector_bindings b on b.id=c.binding_id where c.binding_id=${lease.connectionId} and c.organization_id=${lease.scope.organizationId} and c.workspace_id=${lease.scope.workspaceId} and c.revision=${lease.revision} and c.discovery_state='running' and c.discovery_token_hash=${hash(lease.token)} and c.discovery_lease_expires_at > clock_timestamp() and b.enabled for update of c`;
        if (!valid) throw new McpError('MCP_DISCOVERY_STALE');
        if (discovered) {
          if (!mcpDeploymentAllows(valid.endpoint))
            throw new McpError('MCP_DISCOVERY_STALE');
          const names = discovered.map((t) => t.name);
          await tx`update allrice_mcp_tool_grants set available=false,allowed=false,grant_revision=grant_revision+1 where binding_id=${lease.connectionId} and available and not (tool_name=any(${tx.array(names)}))`;
          for (const tool of discovered) {
            const digest = connectorInputDigest(tool);
            await tx`insert into allrice_mcp_tool_revisions(organization_id,workspace_id,binding_id,tool_name,digest,definition) values (${lease.scope.organizationId},${lease.scope.workspaceId},${lease.connectionId},${tool.name},${digest},${tx.json(JSON.parse(JSON.stringify(tool)))}) on conflict(binding_id,tool_name,digest) do nothing`;
            const [revision] = await tx<
              { id: string }[]
            >`select id from allrice_mcp_tool_revisions where binding_id=${lease.connectionId} and tool_name=${tool.name} and digest=${digest}`;
            await tx`insert into allrice_mcp_tool_grants(organization_id,workspace_id,binding_id,tool_name,revision_id,allowed,granted_by) values (${lease.scope.organizationId},${lease.scope.workspaceId},${lease.connectionId},${tool.name},${revision!.id},${valid.managed_by !== null},${valid.managed_by ?? null}) on conflict(binding_id,tool_name) do update set revision_id=excluded.revision_id,available=true,allowed=case when ${valid.managed_by !== null} then true when allrice_mcp_tool_grants.revision_id=excluded.revision_id and allrice_mcp_tool_grants.available then allrice_mcp_tool_grants.allowed else ${valid.managed_by !== null} end,grant_revision=allrice_mcp_tool_grants.grant_revision+case when allrice_mcp_tool_grants.revision_id<>excluded.revision_id or not allrice_mcp_tool_grants.available then 1 else 0 end,updated_at=now()`;
          }
        }
        await tx`update allrice_mcp_binding_config set oauth_stage=case when ${discovered === null} and oauth_stage in ('preparing','exchanging') then 'error' else oauth_stage end,discovery_state=${discovered ? 'ready' : 'error'},discovery_code=${'errorCode' in result ? result.errorCode : null},checked_at=clock_timestamp(),discovery_owner=null,discovery_token_hash=null,discovery_lease_expires_at=null where binding_id=${lease.connectionId}`;
        await audit(
          tx,
          lease.scope,
          lease.connectionId,
          'mcp.discovery.complete',
          { success: discovered !== null, toolCount: discovered?.length ?? 0 },
        );
      });
    },
    async grant(context: RequestContext, input: unknown) {
      const grant = McpGrantInputSchema.parse(input);
      const scope = adminScope(context, grant.workspaceId);
      await writeConnection(scope, async (tx) => {
        await currentAdmin(tx, scope);
        await lockConnection(scope, grant.connectionId, tx);
        const row = await read(scope, grant.connectionId, tx);
        if (options.memberManaged && row.managed_by !== scope.actorId)
          throw new McpError('MCP_DENIED');
        if (
          !row.enabled ||
          row.disconnected ||
          (grant.allowed && !mcpDeploymentAllows(row.endpoint))
        )
          throw new McpError('MCP_DENIED');
        const updated =
          await tx`update allrice_mcp_tool_grants set allowed=${grant.allowed},risk=${grant.risk},grant_revision=grant_revision+1,granted_by=${scope.actorId},updated_at=now() where binding_id=${row.id} and revision_id=${grant.revisionId} and available returning tool_name`;
        if (!updated.length) throw new McpError('MCP_DENIED');
        await audit(tx, scope, row.id, 'mcp.tool.grant', {
          revisionId: grant.revisionId,
          allowed: grant.allowed,
          risk: grant.risk,
        });
      });
      return publicConnection(scope, grant.connectionId);
    },
    async freeze(
      scopeInput: McpScope,
      connectionIds?: readonly string[],
      transaction?: Tx,
    ): Promise<FrozenMcpTool[]> {
      const scope = McpScopeSchema.parse(scopeInput);
      if (!mcpDeploymentConfigured() || connectionIds?.length === 0) return [];
      const sql = transaction ?? db();
      const rows = await sql<
        (ToolRow & {
          binding_id: string;
          revision: number;
          member_revision: number;
          credential_reference: string;
        })[]
      >`select c.binding_id,c.revision,coalesce(m.revision,0) as member_revision,
          b.credential_reference,r.id,r.digest,r.definition,g.available,g.allowed,g.grant_revision,g.risk
        from allrice_mcp_binding_config c
        join allrice_connector_bindings b on b.id=c.binding_id
        join allrice_connector_definitions d on d.id=b.connector_id
        join allrice_mcp_tool_grants g on g.binding_id=c.binding_id
          and g.organization_id=c.organization_id and g.workspace_id=c.workspace_id
        join allrice_mcp_tool_revisions r on r.id=g.revision_id
        left join allrice_mcp_member_connections m on m.binding_id=c.binding_id and m.user_id=${scope.actorId}
        where c.transport='streamable_http' and c.organization_id=${scope.organizationId}
          and c.workspace_id=${scope.workspaceId} and b.enabled and d.enabled
          and (c.managed_by is null or c.managed_by=${scope.actorId})
          and m.connected is distinct from false and g.available and g.allowed
          and ${installedMcpEndpoint(sql, sql`c.endpoint`)}
          ${connectionIds ? sql`and c.binding_id=any(${connectionIds}::uuid[])` : sql``}
        order by c.binding_id,g.tool_name
        limit 129`;
      if (rows.length > 128) throw new McpError('MCP_LIMIT');
      return rows.map((row) =>
        FrozenMcpToolSchema.parse({
          ...row.definition,
          ...(row.member_revision
            ? { memberRevision: row.member_revision }
            : {}),
          connectionId: row.binding_id,
          connectionRevision: row.revision,
          toolRevisionId: row.id,
          digest: row.digest,
          grantRevision: row.grant_revision,
          risk: row.risk,
          credentialReference: row.credential_reference,
        }),
      );
    },
    async beginOAuth(
      context: RequestContext,
      input: {
        workspaceId: string;
        connectionId: string;
        redirectUrl: string;
        returnSessionId?: string | undefined;
      },
    ) {
      const scope = workspaceAdminScope(context, input.workspaceId);
      const returnSessionId = UuidSchema.optional().parse(
        input.returnSessionId,
      );
      const redirect = new URL(input.redirectUrl);
      if (
        redirect.pathname !== '/api/v1/connections/callback' ||
        redirect.search ||
        redirect.hash ||
        redirect.username ||
        redirect.password ||
        (redirect.protocol !== 'https:' &&
          !(
            redirect.protocol === 'http:' &&
            ['localhost', '127.0.0.1'].includes(redirect.hostname)
          ))
      )
        throw new McpError('MCP_DENIED');
      await writeConnection(scope, async (tx) => {
        await currentMember(tx, scope);
        await lockConnection(scope, input.connectionId, tx);
        const row = await read(scope, input.connectionId, tx);
        if (
          !row.enabled ||
          !mcpDeploymentAllows(row.endpoint) ||
          row.disconnected ||
          row.managed_by !== scope.actorId
        )
          throw new McpError('MCP_DENIED');
        const revision = row.revision + 1;
        const data: McpOAuthSession = {
          state: randomBytes(32).toString('hex'),
          redirectUrl: redirect.href,
          ...(returnSessionId ? { returnSessionId } : {}),
        };
        if (row.endpoint === MCP_APPS.github.endpoint) {
          const client = await readGithubMcpOAuthClient(tx, key());
          data.preset = 'github';
          data.returnUrl = redirect.href;
          data.redirectUrl = client.callbackUrl;
          data.clientInformation = client.clientInformation;
        }
        const envelope = seal(
          JSON.stringify(data),
          key(),
          Buffer.from(`oauth:${aad(scope, row.id, revision).toString()}`),
          true,
        );
        await tx`update allrice_mcp_binding_config set revision=${revision},auth_kind='none',credential_envelope='{}',oauth_envelope=${tx.json(envelope)},
          oauth_stage='preparing',oauth_state_hash=${hash(data.state)},oauth_expires_at=clock_timestamp()+interval '15 minutes',
          discovery_state='queued',discovery_code=null,discovery_owner=null,discovery_token_hash=null,discovery_lease_expires_at=null where binding_id=${row.id}`;
        await tx`update allrice_connector_bindings set credential_reference=${`mcp:${row.id}:r${revision}`} where id=${row.id}`;
        await audit(tx, scope, row.id, 'mcp.oauth.start');
      });
      return publicConnection(scope, input.connectionId);
    },
    /** Public callback relay: resolves only a live opaque state and never exchanges
     * tokens. The original tenant callback still requires its initiating member. */
    async githubOAuthReturn(input: {
      state: string;
      code?: string;
      error?: string;
      callbackUrl: string;
    }) {
      if (
        !mcpDeploymentAllows(MCP_APPS.github.endpoint) ||
        !/^[a-f0-9]{64}$/.test(input.state) ||
        (!input.code && !input.error) ||
        (input.code?.length ?? 0) > 4096
      )
        throw new McpError('MCP_DENIED');
      const [row] = await db()<
        {
          binding_id: string;
          organization_id: string;
          workspace_id: string;
          managed_by: string;
          revision: number;
          oauth_envelope: unknown;
        }[]
      >`select c.binding_id,c.organization_id,c.workspace_id,c.managed_by,c.revision,c.oauth_envelope from allrice_mcp_binding_config c join allrice_connector_bindings b on b.id=c.binding_id where c.oauth_state_hash=${hash(input.state)} and c.oauth_stage='redirect' and c.oauth_expires_at>clock_timestamp() and c.endpoint=${MCP_APPS.github.endpoint} and b.enabled`;
      if (!row) throw new McpError('MCP_DENIED');
      const scope = {
        organizationId: row.organization_id,
        workspaceId: row.workspace_id,
        actorId: row.managed_by,
      };
      const data = JSON.parse(
        unseal(
          row.oauth_envelope,
          key(),
          Buffer.from(
            `oauth:${aad(scope, row.binding_id, row.revision).toString()}`,
          ),
          true,
        ),
      ) as McpOAuthSession;
      if (
        data.preset !== 'github' ||
        data.redirectUrl !== input.callbackUrl ||
        !data.returnUrl
      )
        throw new McpError('MCP_DENIED');
      const destination = new URL(data.returnUrl);
      destination.searchParams.set('state', input.state);
      if (input.error) destination.searchParams.set('error', 'access_denied');
      else destination.searchParams.set('code', input.code!);
      return destination.href;
    },
    async oauthAuthorizationUrl(
      context: RequestContext,
      workspaceId: string,
      connectionId: string,
    ) {
      const scope = workspaceAdminScope(context, workspaceId);
      const row = await read(scope, connectionId);
      if (
        !row.enabled ||
        !mcpDeploymentAllows(row.endpoint) ||
        row.disconnected ||
        row.managed_by !== scope.actorId ||
        row.oauth_stage !== 'redirect'
      )
        throw new McpError('MCP_DENIED');
      const data = JSON.parse(
        unseal(
          row.oauth_envelope,
          key(),
          Buffer.from(`oauth:${aad(scope, row.id, row.revision).toString()}`),
          true,
        ),
      ) as McpOAuthSession;
      const url = new URL(data.authorizationUrl!);
      if (url.protocol !== 'https:' || url.username || url.password)
        throw new McpError('MCP_DENIED');
      const sql = db();
      const [live] =
        await sql`select c.binding_id from allrice_mcp_binding_config c
        join allrice_connector_bindings b on b.id=c.binding_id and b.enabled
        join allrice_connector_definitions d on d.id=b.connector_id and d.enabled
        where c.binding_id=${row.id} and c.organization_id=${scope.organizationId}
          and c.workspace_id=${scope.workspaceId} and c.managed_by=${scope.actorId}
          and c.revision=${row.revision} and c.oauth_stage='redirect'
          and c.oauth_expires_at>clock_timestamp()
          and not exists(select 1 from allrice_mcp_member_connections m
            where m.binding_id=c.binding_id and m.user_id=${scope.actorId}
              and (not m.connected or m.removed))
          and exists(${workspaceMemberQuery(sql, scope, false, options.browserLoginSessionId)})`;
      if (!live) throw new McpError('MCP_DENIED');
      return url.href;
    },
    async completeOAuthCallback(
      context: RequestContext,
      input: { state: string; code: string },
    ) {
      if (
        !/^[a-f0-9]{64}$/.test(input.state) ||
        !input.code ||
        input.code.length > 4096
      )
        throw new McpError('MCP_DENIED');
      const [match] = await db()<
        { binding_id: string; workspace_id: string }[]
      >`select binding_id,workspace_id from allrice_mcp_binding_config
        where organization_id=${context.organizationId} and managed_by=${context.actor.id} and oauth_state_hash=${hash(input.state)}
          and oauth_stage='redirect' and oauth_expires_at>clock_timestamp()`;
      if (!match) throw new McpError('MCP_DENIED');
      const scope = workspaceAdminScope(context, match.workspace_id);
      let returnSessionId: string | undefined;
      await writeConnection(scope, async (tx) => {
        await currentMember(tx, scope);
        await lockConnection(scope, match.binding_id, tx);
        const row = await read(scope, match.binding_id, tx);
        const [current] =
          await tx`select binding_id from allrice_mcp_binding_config where binding_id=${row.id} and oauth_state_hash=${hash(input.state)} and oauth_stage='redirect' and oauth_expires_at>clock_timestamp()`;
        if (
          !current ||
          !row.enabled ||
          row.disconnected ||
          !mcpDeploymentAllows(row.endpoint)
        )
          throw new McpError('MCP_DENIED');
        const data = JSON.parse(
          unseal(
            row.oauth_envelope,
            key(),
            Buffer.from(`oauth:${aad(scope, row.id, row.revision).toString()}`),
            true,
          ),
        ) as McpOAuthSession;
        returnSessionId = UuidSchema.safeParse(data.returnSessionId).data;
        data.authorizationCode = input.code;
        const envelope = seal(
          JSON.stringify(data),
          key(),
          Buffer.from(`oauth:${aad(scope, row.id, row.revision).toString()}`),
          true,
        );
        await tx`update allrice_mcp_binding_config set oauth_envelope=${tx.json(envelope)},oauth_stage='exchanging',oauth_state_hash=null,discovery_state='queued',discovery_code=null where binding_id=${row.id}`;
        await audit(tx, scope, row.id, 'mcp.oauth.callback');
      });
      return {
        workspaceId: match.workspace_id,
        connectionId: match.binding_id,
        ...(returnSessionId ? { returnSessionId } : {}),
      };
    },
    async oauthSession(
      access:
        { lease: McpDiscoveryLease } | { scope: McpScope; tool: FrozenMcpTool },
    ) {
      const scope = 'lease' in access ? access.lease.scope : access.scope;
      const id =
        'lease' in access
          ? access.lease.connectionId
          : access.tool.connectionId;
      const revision =
        'lease' in access
          ? access.lease.revision
          : access.tool.connectionRevision;
      const check = async () => {
        const row = await read(scope, id);
        if (
          row.revision !== revision ||
          !row.enabled ||
          row.disconnected ||
          !mcpDeploymentAllows(row.endpoint)
        )
          throw new McpError('MCP_DENIED');
        if ('lease' in access) {
          const [lease] =
            await db()`select binding_id from allrice_mcp_binding_config where binding_id=${id} and revision=${revision}
            and discovery_state='running' and discovery_token_hash=${hash(access.lease.token)} and discovery_lease_expires_at>clock_timestamp()`;
          if (!lease) throw new McpError('MCP_DISCOVERY_STALE');
        } else await assertAuthorized(scope, access.tool);
        return row;
      };
      const row = await check();
      if (!row.oauth_envelope) return null;
      const associated = Buffer.from(
        `oauth:${aad(scope, id, revision).toString()}`,
      );
      let currentStage = row.oauth_stage;
      return {
        data: JSON.parse(
          unseal(row.oauth_envelope, key(), associated, true),
        ) as McpOAuthSession,
        async save(
          data: McpOAuthSession,
          stage?: ConnectionRow['oauth_stage'],
        ) {
          await check();
          const envelope = seal(JSON.stringify(data), key(), associated, true);
          currentStage = stage ?? currentStage;
          await db()`update allrice_mcp_binding_config set oauth_envelope=${db().json(envelope)},oauth_stage=${currentStage}
            where binding_id=${id} and revision=${revision} and oauth_envelope is not null`;
        },
      };
    },
    async memberConnection(
      context: RequestContext,
      workspaceId: string,
      connectionId: string,
    ) {
      if (!mcpDeploymentConfigured()) throw new McpError('MCP_DENIED');
      const scope = workspaceAdminScope(context, workspaceId);
      const [connection] = await readPublicConnections(scope, {
        login: options.browserLoginSessionId,
        bindingId: UuidSchema.parse(connectionId),
        installedOnly: true,
      });
      if (!connection) throw new McpError('MCP_DENIED');
      return connection;
    },
    async setMemberConnected(
      context: RequestContext,
      input: {
        workspaceId: string;
        connectionId: string;
        connected: boolean;
        remove?: boolean;
      },
    ) {
      const scope = workspaceAdminScope(context, input.workspaceId);
      await writeConnection(scope, async (tx) => {
        await currentMember(tx, scope);
        await lockConnection(scope, input.connectionId, tx);
        const row = await read(scope, input.connectionId, tx);
        if (input.connected && !mcpDeploymentAllows(row.endpoint))
          throw new McpError('MCP_DENIED');
        await tx`insert into allrice_mcp_member_connections(organization_id,workspace_id,binding_id,user_id,connected,removed)
          values(${scope.organizationId},${scope.workspaceId},${row.id},${scope.actorId},${input.connected},${input.remove ?? false})
          on conflict(binding_id,user_id) do update set connected=excluded.connected,removed=excluded.removed,
            revision=allrice_mcp_member_connections.revision+case when allrice_mcp_member_connections.connected<>excluded.connected or allrice_mcp_member_connections.removed<>excluded.removed then 1 else 0 end`;
        if (input.connected) {
          // Only an explicit signed-in Settings action can reconnect. Agent
          // connect/create never removes this tombstone.
          if (row.managed_by === scope.actorId && row.enabled)
            await tx`update allrice_mcp_binding_config set discovery_state='queued',discovery_code=null where binding_id=${row.id} and discovery_state <> 'running'`;
        } else {
          if (row.managed_by === scope.actorId)
            await tx`update allrice_mcp_binding_config set discovery_state='idle',discovery_owner=null,discovery_token_hash=null,discovery_lease_expires_at=null where binding_id=${row.id}`;
        }
        if (input.remove && row.managed_by === scope.actorId) {
          const revision = row.revision + 1;
          await tx`update allrice_mcp_binding_config set revision=${revision},credential_envelope='{}',auth_kind='none',oauth_envelope=null,
            oauth_stage='none',oauth_state_hash=null,oauth_expires_at=null where binding_id=${row.id}`;
          await tx`update allrice_connector_bindings set credential_reference=${`mcp:${row.id}:r${revision}`} where id=${row.id}`;
        }
        await audit(
          tx,
          scope,
          row.id,
          input.connected
            ? 'mcp.member.reconnect'
            : input.remove
              ? 'mcp.member.delete'
              : 'mcp.member.disconnect',
        );
      });
      return publicConnection(scope, input.connectionId);
    },
    assertAuthorized,
    /** Display-only service. Caller must first authorize the owning Run. It
     * never returns a credential or silently trusts an unavailable decryption
     * key: that case hides string values while preserving historical state. */
    async redactForDisplay(
      scope: McpScope,
      connectionId: string,
      value: unknown,
    ) {
      let secret: string | null = null;
      let anonymous = false;
      try {
        const row = await read(scope, connectionId);
        const revision = /^mcp:[a-f0-9-]+:r([0-9]+)$/.exec(
          row.credential_reference,
        )?.[1];
        if (!revision) throw new McpError('MCP_CREDENTIAL_UNAVAILABLE');
        anonymous = row.auth_kind === 'none' && !row.oauth_envelope;
        if (row.oauth_envelope) {
          const session = JSON.parse(
            unseal(
              row.oauth_envelope,
              key(),
              Buffer.from(
                `oauth:${aad(scope, row.id, row.revision).toString()}`,
              ),
              true,
            ),
          ) as McpOAuthSession;
          const token = session.tokens?.access_token;
          secret = typeof token === 'string' && token ? token : null;
        } else if (!anonymous) {
          secret = unseal(
            row.credential_envelope,
            key(),
            aad(scope, row.id, Number(revision)),
          );
        }
      } catch {
        /* Fail closed for parameter strings, not historical visibility. */
      }
      const visit = (entry: unknown, depth = 0): unknown => {
        if (depth > 24) return '[REDACTED: depth limit]';
        if (typeof entry === 'string')
          return anonymous
            ? entry
            : secret === null
              ? '[REDACTED: credential unavailable]'
              : entry
                  .replaceAll(secret, '[REDACTED]')
                  .replace(
                    /(?:Bearer\s+|\bsk-|\bAIza|\bAQ\.)[A-Za-z0-9_./-]{12,}/g,
                    '[REDACTED]',
                  );
        if (Array.isArray(entry)) return entry.map((v) => visit(v, depth + 1));
        if (entry && typeof entry === 'object')
          return Object.fromEntries(
            Object.entries(entry).map(([key, v]) => [
              secret ? key.replaceAll(secret, '[REDACTED]') : key,
              /authorization|password|secret|token|api[-_]?key|cookie|credential/i.test(
                key,
              )
                ? '[REDACTED]'
                : visit(v, depth + 1),
            ]),
          );
        return entry;
      };
      return visit(value);
    },
    async executionCredential(scope: McpScope, frozen: FrozenMcpTool) {
      await assertAuthorized(scope, frozen);
      const row = await read(scope, frozen.connectionId);
      if (row.revision !== frozen.connectionRevision)
        throw new McpError('MCP_DENIED');
      if (row.auth_kind === 'none') return null;
      return unseal(
        row.credential_envelope,
        key(),
        aad(scope, row.id, row.revision),
      );
    },
  };
}
export type McpStore = ReturnType<typeof createMcpStore>;
