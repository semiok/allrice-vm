import { singleCompanyAccountGuest } from '@allrice/contracts/account-guest-runtime';
import {
  existingSingleCompanyForBootstrap,
  isSingleCompanyLimitViolation,
  SingleCompanyLimitError,
} from './single-company.ts';
import { isPlatformAdmin } from './platform-authority.ts';
import type postgres from 'postgres';
import {
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
  createHash,
} from 'node:crypto';

import {
  EmailSchema,
  LoginInputSchema,
  PasswordSchema,
  ExistingPasswordSchema,
  organizationInitialPassword,
  UsernameSchema,
  ChangePasswordInputSchema,
  UuidSchema,
  type Membership,
  type RequestContext,
  type Role,
} from '@allrice/contracts';

import { getDatabase, withDatabaseShortRead } from './core/client.ts';
import { synchronizeTenantMembershipAccess } from './tenant-employee-access.ts';

const passwordParameters = { N: 16_384, r: 8, p: 1 } as const;
const missingPasswordHash = [
  'scrypt',
  passwordParameters.N,
  passwordParameters.r,
  passwordParameters.p,
  Buffer.alloc(16).toString('base64url'),
  Buffer.alloc(64).toString('base64url'),
].join('$');
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;

interface UserRow {
  id: string;
  username: string | null;
  email: string;
  display_name: string;
  password_hash: string;
  status: 'invited' | 'active' | 'disabled';
}

interface SessionRow {
  id: string;
  user_id: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  status: UserRow['status'];
}

interface MembershipRow {
  id: string;
  user_id: string;
  organization_id: string;
  workspace_id: string | null;
  role: Role;
  active: boolean;
}

export class IdentityError extends Error {
  constructor(
    public readonly code:
      | 'authentication_failed'
      | 'account_disabled'
      | 'authorization_denied'
      | 'portal_account_mismatch'
      | 'tenant_context_invalid',
    public readonly loginSessionId?: string,
  ) {
    super(code);
  }
}

export async function findWritableOrganizationWorkspace(
  context: Pick<
    RequestContext,
    'actor' | 'organizationId' | 'workspaceId' | 'sessionId'
  >,
) {
  if (context.actor.type !== 'user') return null;
  const { workspaceId } = context;
  const sessionId = context.sessionId ?? null;
  const sql = getDatabase();
  const [workspace] = await sql<{ id: string }[]>`
    select w.id from allrice_workspaces w
    join allrice_organizations o
      on o.id=w.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
    join allrice_users u on u.id=${context.actor.id} and u.status='active'
    where w.organization_id=${context.organizationId} and w.archived_at is null
      and (${workspaceId}::uuid is null or w.id=${workspaceId})
      and (${sessionId}::uuid is null or exists(select 1 from allrice_sessions s
        where s.id=${sessionId} and s.user_id=u.id and s.revoked_at is null
          and s.expires_at>clock_timestamp()))
      and exists (select 1 from allrice_memberships m
        where m.organization_id=w.organization_id and m.user_id=u.id
          and m.active and m.role in ('admin','member')
          and (m.workspace_id is null or m.workspace_id=w.id))
    order by (w.id=${context.workspaceId}) desc nulls last,w.created_at,w.id limit 1`;
  return workspace?.id ?? null;
}

function derivePassword(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, passwordParameters, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey as Buffer);
    });
  });
}

export async function hashPassword(password: string) {
  return encodePassword(PasswordSchema.parse(password));
}

export async function hashOrganizationInitialPassword(username: string) {
  return encodePassword(organizationInitialPassword(username));
}

async function encodePassword(parsed: string) {
  const salt = randomBytes(16);
  const derived = await derivePassword(parsed, salt);
  return [
    'scrypt',
    passwordParameters.N,
    passwordParameters.r,
    passwordParameters.p,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password: string, encoded: string) {
  const [algorithm, n, r, p, saltValue, hashValue] = encoded.split('$');
  const supported =
    algorithm === 'scrypt' &&
    Number(n) === passwordParameters.N &&
    Number(r) === passwordParameters.r &&
    Number(p) === passwordParameters.p;
  const hash = Buffer.from(hashValue ?? '', 'base64url');
  const salt = Buffer.from(saltValue ?? '', 'base64url');
  const valid = supported && hash.length === 64 && salt.length === 16;
  const actual = await derivePassword(
    ExistingPasswordSchema.parse(password),
    valid ? salt : Buffer.alloc(16),
  );
  const matches = timingSafeEqual(valid ? hash : Buffer.alloc(64), actual);
  return valid && matches;
}

export function hashOpaqueToken(token: string) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function makeOpaqueToken() {
  return randomBytes(32).toString('base64url');
}

/** Denial-only lookup. The caller supplies the original cookie or the
 * already-authorized login and its owner. No tenant authority is returned. */
export async function readAccountDisabledLogin(
  login:
    | { token: string; personId?: string }
    | { loginSessionId: string; personId: string },
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
) {
  const [disabled] = await sql<{ id: string }[]>`
    select s.id from allrice_sessions s
    join allrice_users u on u.id=s.user_id and u.status='disabled'
    where ${
      'token' in login
        ? sql`s.token_hash=${hashOpaqueToken(login.token)}`
        : sql`s.id=${login.loginSessionId}`
    }
      and (${login.personId ?? null}::uuid is null or s.user_id=${login.personId ?? null})
      and s.revocation_reason='account_disabled' and s.expires_at>clock_timestamp()`;
  return disabled?.id;
}

export async function readAccountDisabledLogins(
  logins: readonly { loginSessionId: string; personId: string }[],
) {
  const sql = getDatabase();
  const rows = await sql<{ id: string }[]>`
    select s.id
    from unnest(
      ${logins.map(({ loginSessionId }) => loginSessionId)}::uuid[],
      ${logins.map(({ personId }) => personId)}::uuid[]
    ) principal(session_id, person_id)
    join allrice_sessions s on s.id=principal.session_id and s.user_id=principal.person_id
    join allrice_users u on u.id=s.user_id and u.status='disabled'
    where s.revocation_reason='account_disabled' and s.expires_at>clock_timestamp()`;
  return new Set(rows.map(({ id }) => id));
}

async function recordAudit(input: {
  organizationId: string;
  workspaceId: string | null;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  decision: 'allowed' | 'denied' | 'recorded';
  reason: string;
  requestId: string | null;
}) {
  const sql = getDatabase();
  await sql`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type,
      resource_id, decision, reason, request_id
    ) values (
      ${input.organizationId}, ${input.workspaceId}, ${input.actorId},
      ${input.action}, ${input.resourceType}, ${input.resourceId},
      ${input.decision}, ${input.reason}, ${input.requestId}
    )
  `;
}

async function insertSession(sql: postgres.TransactionSql, userId: string) {
  const parsedUserId = UuidSchema.parse(userId);
  const token = makeOpaqueToken();
  const expiresAt = new Date(Date.now() + sessionLifetimeMs);
  const rows = await sql<{ id: string }[]>`
    insert into allrice_sessions (user_id, token_hash, expires_at)
    values (${parsedUserId}, ${hashOpaqueToken(token)}, ${expiresAt})
    returning id
  `;
  const session = rows[0];
  if (!session) throw new Error('session creation failed');
  return { id: session.id, token, expiresAt: expiresAt.toISOString() };
}

export async function createSession(userId: string) {
  return getDatabase().begin(async (transaction) => {
    const [user] = await transaction<UserRow[]>`
      select id, status from allrice_users where id=${UuidSchema.parse(userId)} for update`;
    if (user?.status !== 'active')
      throw new IdentityError('authentication_failed');
    return insertSession(transaction, user.id);
  });
}

/**
 * Provisions the deliberately small, deployment-owned principals used by the
 * temporary multi-domain portal. This is not a public sign-up path: callers
 * must authenticate the bootstrap credential before invoking it, and neither
 * the credential nor its hash is stored in the AllRice identity tables.
 *
 * The function is intentionally idempotent so a fresh development deployment
 * can materialize the platform and tenant boundaries from trusted server
 * configuration. `pnpm identity:bootstrap` uses it for the first account.
 */
export async function ensureBootstrapPortalPrincipal(
  input: {
    organizationSlug: string;
    organizationName: string;
    workspaceSlug: string;
    workspaceName: string;
    managedCompany?: true;
    email: string;
    displayName: string;
    role: Role;
    /** Login for a newly created account only; an existing account is never changed. */
    login?: { username: string; password: string };
  },
  sql = getDatabase(),
) {
  const email = EmailSchema.parse(input.email);
  const username = input.login
    ? UsernameSchema.parse(input.login.username)
    : null;
  const passwordHash = await hashPassword(
    input.login?.password ?? randomBytes(32).toString('base64url'),
  );
  return sql
    .begin(async (transaction) => {
      await transaction`select pg_advisory_xact_lock(hashtext(${`portal-principal:${email}`}))`;
      const singleCompany = singleCompanyAccountGuest();
      if (
        singleCompany &&
        (input.organizationSlug === 'allrice-platform' ||
          input.workspaceSlug !== 'default')
      )
        throw Error('OPS_SINGLE_COMPANY_BOOTSTRAP_CONFLICT');
      const existing = singleCompany
        ? await existingSingleCompanyForBootstrap(
            transaction,
            input.organizationSlug,
          )
        : undefined;
      const managed = singleCompany || input.managedCompany;
      const organizations = existing
        ? []
        : await transaction<{ id: string }[]>`
      insert into allrice_organizations (slug, name${managed ? transaction`, managed_employee_roster` : transaction``})
      values (${input.organizationSlug}, ${input.organizationName}${managed ? transaction`, true` : transaction``})
      ${singleCompany ? transaction`on conflict do nothing` : transaction`on conflict (slug) do nothing`}
      returning id
    `;
      const [organization] = await transaction<{ id: string }[]>`
      select id from allrice_organizations where slug=${input.organizationSlug} and archived_at is null`;
      if (!organization) throw new IdentityError('authorization_denied');

      await transaction<{ id: string }[]>`
      insert into allrice_workspaces (organization_id, slug, name)
      values (${organization.id}, ${input.workspaceSlug}, ${input.workspaceName})
      on conflict (organization_id, slug) do nothing
      returning id
    `;
      const [workspace] = await transaction<{ id: string }[]>`
      select id from allrice_workspaces where organization_id=${organization.id}
        and slug=${input.workspaceSlug} and archived_at is null`;
      if (!workspace) throw new IdentityError('authorization_denied');
      if (managed && organizations.length > 0)
        await transaction`update allrice_organizations
        set default_workspace_id=${workspace.id} where id=${organization.id}`;

      const existingUsers = await transaction<UserRow[]>`
      select id, email, display_name, password_hash, status
      from allrice_users where email = ${email}
      for share
    `;
      let user = existingUsers[0];
      if (!user) {
        const users = await transaction<UserRow[]>`
        insert into allrice_users (email, username, display_name, password_hash, status)
        values (${email}, ${username}, ${input.displayName}, ${passwordHash}, 'active')
        returning id, email, display_name, password_hash, status
      `;
        user = users[0];
      } else if (user.status !== 'active')
        throw new IdentityError('authentication_failed');
      if (!user) throw new Error('portal user provisioning failed');

      // Provision only a new principal / new tenant. Existing member removal,
      // deactivation and role changes are authoritative, including across login.
      if (!existingUsers.length || organizations.length)
        await transaction`
      insert into allrice_memberships (
        organization_id, workspace_id, user_id, role, active
      ) values (
        ${organization.id}, null, ${user.id}, ${input.role === 'admin' ? 'member' : input.role}, true
      )
      on conflict (organization_id, workspace_id, user_id)
      do nothing
    `;

      const [membership] = await transaction`
      select id from allrice_memberships where organization_id=${organization.id}
        and user_id=${user.id} and active
        and (workspace_id is null or workspace_id=${workspace.id}) limit 1`;
      if (!membership) throw new IdentityError('authorization_denied');
      // Only bootstrap events provision inheritance; repeat login is not a grant writer.
      if (!existingUsers.length || organizations.length)
        await synchronizeTenantMembershipAccess(transaction, {
          organizationId: organization.id,
          workspaceId: null,
          personIds: [user.id],
        });

      return {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.display_name,
        },
        organizationId: organization.id,
        workspaceId: workspace.id,
        created: existingUsers.length === 0,
      };
    })
    .catch((error: unknown) => {
      if (isSingleCompanyLimitViolation(error))
        throw new SingleCompanyLimitError();
      throw error;
    });
}

export async function login(
  input: unknown,
  expectedEmail?: string,
  expectedAccountKind?: 'employee' | 'platform_admin',
) {
  const credentials = LoginInputSchema.parse(input);
  const sql = getDatabase();
  const [candidate] = await sql<UserRow[]>`
    select id, username, email, display_name, password_hash, status
    from allrice_users
    where (${credentials.username ?? null}::text is not null and username=${credentials.username ?? null})
       or (${credentials.email ?? null}::text is not null and lower(email)=${credentials.email ?? null})`;
  const verified = await verifyPassword(
    credentials.password,
    candidate?.password_hash ?? missingPasswordHash,
  );
  if (
    !verified ||
    !candidate ||
    (expectedEmail &&
      candidate.email.toLowerCase() !== EmailSchema.parse(expectedEmail))
  )
    throw new IdentityError('authentication_failed');

  return sql.begin(async (transaction) => {
    // Pin the verified credentials and current status against password reset
    // and account freeze. Password hashing is outside the transaction.
    const [user] = await transaction<UserRow[]>`
      select id, username, email, display_name, password_hash, status
      from allrice_users where id=${candidate.id} for update`;
    if (
      !user ||
      user.password_hash !== candidate.password_hash ||
      user.username !== candidate.username ||
      user.email !== candidate.email
    )
      throw new IdentityError('authentication_failed');
    if (user.status === 'disabled') throw new IdentityError('account_disabled');
    if (user.status !== 'active')
      throw new IdentityError('authentication_failed');
    if (expectedAccountKind) {
      const admin = await isPlatformAdmin(
        { actor: { type: 'user', id: user.id } },
        transaction,
      );
      if (admin !== (expectedAccountKind === 'platform_admin'))
        throw new IdentityError('portal_account_mismatch');
    }
    // Platform authority is deployment-owned and independent of company membership.
    // Only the explicit admin entry may bypass the tenant membership requirement.
    if (expectedAccountKind !== 'platform_admin') {
      const [membership] = await transaction`
        select m.id from allrice_memberships m
        join allrice_organizations o on o.id=m.organization_id and o.archived_at is null
        where m.user_id=${user.id} and m.active
        and (m.workspace_id is null or exists (select 1 from allrice_workspaces w
          where w.id=m.workspace_id and w.archived_at is null)) limit 1`;
      if (!membership) throw new IdentityError('authorization_denied');
    }
    return {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.display_name,
      },
      session: await insertSession(transaction, user.id),
    };
  });
}

/** Trusted bootstrap/migration only. Re-running never resets an existing login. */
export async function initializeAccountLogin(input: {
  userId: string;
  username: string;
  password: string;
}) {
  const username = UsernameSchema.parse(input.username);
  const passwordHash = await hashPassword(input.password);
  return getDatabase().begin(async (transaction) => {
    const [user] = await transaction<UserRow[]>`
      select id, username, status from allrice_users where id=${UuidSchema.parse(input.userId)} for update`;
    if (user?.status !== 'active')
      throw new IdentityError('authentication_failed');
    if (user.username) return { username: user.username, initialized: false };
    await transaction`update allrice_users set username=${username}, password_hash=${passwordHash}, updated_at=now()
      where id=${user.id}`;
    await transaction`update allrice_sessions set revoked_at=now() where user_id=${user.id} and revoked_at is null`;
    return { username, initialized: true };
  });
}

/** Transitional portal lookup: membership remains authoritative after migration. */
export async function getLegacyPortalAccount(input: {
  email: string;
  organizationSlug: string;
  workspaceSlug: string;
}) {
  const [row] = await getDatabase()<
    {
      id: string;
      username: string | null;
      organization_id: string;
      workspace_id: string;
    }[]
  >`select u.id, u.username, o.id as organization_id, w.id as workspace_id
    from allrice_users u
    join allrice_memberships m on m.user_id=u.id and m.active
    join allrice_organizations o on o.id=m.organization_id and o.archived_at is null
    join allrice_workspaces w on w.organization_id=o.id and w.archived_at is null
      and (m.workspace_id is null or m.workspace_id=w.id)
    where lower(u.email)=${EmailSchema.parse(input.email)}
      and o.slug=${input.organizationSlug} and w.slug=${input.workspaceSlug} limit 1`;
  return row ?? null;
}

type PlatformSessionSql =
  ReturnType<typeof getDatabase> | postgres.TransactionSql;

/** Server-owned scope for the installation's configured administrators. */
export async function getPlatformPortalAccount(input: { email: string }) {
  return readPlatformPortalAccount(input, getDatabase());
}

async function readPlatformPortalAccount(
  input: { email: string },
  sql: PlatformSessionSql,
) {
  const [row] = await sql<
    {
      id: string;
      username: string | null;
      organization_id: string;
      workspace_id: string;
    }[]
  >`select u.id,u.username,o.id organization_id,w.id workspace_id
    from allrice_users u
    cross join allrice_organizations o
    join allrice_workspaces w on w.organization_id=o.id
    where lower(u.email)=${EmailSchema.parse(input.email)} and u.status='active'
      and o.archived_at is null and w.archived_at is null
      ${
        singleCompanyAccountGuest()
          ? sql`and w.id=o.default_workspace_id and not exists (
            select 1 from allrice_organizations other where other.id<>o.id
          )`
          : sql`and o.slug='allrice-platform' and w.slug='control-plane'`
      }`;
  if (
    !row ||
    !(await isPlatformAdmin({ actor: { type: 'user', id: row.id } }, sql))
  )
    return null;
  return row;
}

/** The installation chooses the admin scope. The login grants no tenant role. */
export async function authenticatePlatformSession(
  token: string,
  signal?: AbortSignal,
): Promise<RequestContext | null> {
  const sql = getDatabase();
  const login = await (signal
    ? withDatabaseShortRead(signal, (tx) => readPlatformSession(token, tx), sql)
    : readPlatformSession(token, sql));
  return login?.context ?? null;
}

type AuthenticatedLogin = {
  context: RequestContext;
  expiresAt: Date;
};

async function readPlatformSession(
  token: string,
  sql: PlatformSessionSql,
): Promise<AuthenticatedLogin | null> {
  const [session] = await sql<(SessionRow & { email: string })[]>`
    select s.id,s.user_id,s.created_at,s.expires_at,s.revoked_at,u.status,u.email
    from allrice_sessions s join allrice_users u on u.id=s.user_id
    where s.token_hash=${hashOpaqueToken(token)} and s.revoked_at is null
      and s.expires_at>now() and u.status='active'`;
  if (!session) return null;
  const account = await readPlatformPortalAccount(
    { email: session.email },
    sql,
  );
  if (!account) return null;
  return {
    expiresAt: session.expires_at,
    context: {
      requestId: randomUUID(),
      sessionId: session.id,
      actor: { type: 'user', id: session.user_id },
      organizationId: account.organization_id,
      workspaceId: account.workspace_id,
      memberships: [],
      authenticatedAt: session.created_at.toISOString(),
    },
  };
}

export async function changePassword(context: RequestContext, input: unknown) {
  const value = ChangePasswordInputSchema.parse(input);
  if (context.actor.type !== 'user')
    throw new IdentityError('authentication_failed');
  const userId = context.actor.id;
  const passwordHash = await hashPassword(value.newPassword);
  await getDatabase().begin(async (transaction) => {
    const [user] = await transaction<UserRow[]>`
      select id, password_hash, status from allrice_users where id=${userId} for update`;
    const [session] = await transaction`
      select id from allrice_sessions where id=${context.sessionId} and user_id=${userId}
        and revoked_at is null and expires_at>now()`;
    if (
      !session ||
      user?.status !== 'active' ||
      !(await verifyPassword(value.currentPassword, user.password_hash))
    )
      throw new IdentityError('authentication_failed');
    await transaction`update allrice_users set password_hash=${passwordHash}, updated_at=now() where id=${userId}`;
    await transaction`update allrice_sessions set revoked_at=now() where user_id=${userId} and revoked_at is null`;
  });
}

type SessionTenant = { organizationId?: string; workspaceId?: string };

async function resolveSessionContext(
  token: string,
  tenant: SessionTenant = {},
  expectedAccountKind?: 'employee',
  options?: { auditTenantDenials: true },
): Promise<AuthenticatedLogin | null> {
  const sql = getDatabase();
  const sessions = await sql<SessionRow[]>`
    select s.id, s.user_id, s.created_at, s.expires_at, s.revoked_at, u.status
    from allrice_sessions s
    join allrice_users u on u.id = s.user_id
    where s.token_hash = ${hashOpaqueToken(token)}
      and s.revoked_at is null
      and s.expires_at > now()
      and u.status = 'active'
  `;
  const session = sessions[0];
  if (!session) return null;
  if (
    expectedAccountKind === 'employee' &&
    (await isPlatformAdmin(
      { actor: { type: 'user', id: session.user_id } },
      sql,
    ))
  )
    return null;
  const memberships = await sql<MembershipRow[]>`
    select m.id, m.user_id, m.organization_id, m.workspace_id, m.role, m.active
    from allrice_memberships m
    join allrice_organizations o on o.id=m.organization_id and o.archived_at is null
    where m.user_id = ${session.user_id} and m.active = true
      and (m.workspace_id is null or exists (select 1 from allrice_workspaces w
        where w.id=m.workspace_id and w.organization_id=m.organization_id and w.archived_at is null))
    order by m.created_at, m.id
  `;
  const organizationId = tenant.organizationId
    ? UuidSchema.safeParse(tenant.organizationId)
    : undefined;
  if (organizationId && !organizationId.success) {
    if (options?.auditTenantDenials && memberships[0]) {
      await recordAudit({
        organizationId: memberships[0].organization_id,
        workspaceId: null,
        actorId: session.user_id,
        action: 'tenant_context.select',
        resourceType: 'organization',
        resourceId: null,
        decision: 'denied',
        reason: 'invalid_organization_id',
        requestId: null,
      });
    }
    throw new IdentityError('tenant_context_invalid');
  }
  const selectedOrganization =
    organizationId?.data.toLowerCase() ?? memberships[0]?.organization_id;
  if (
    !selectedOrganization ||
    !memberships.some(
      (membership) => membership.organization_id === selectedOrganization,
    )
  ) {
    if (options?.auditTenantDenials && memberships[0]) {
      await recordAudit({
        organizationId: memberships[0].organization_id,
        workspaceId: null,
        actorId: session.user_id,
        action: 'tenant_context.select',
        resourceType: 'organization',
        resourceId: organizationId?.data ?? null,
        decision: 'denied',
        reason: 'organization_membership_missing',
        requestId: null,
      });
    }
    throw new IdentityError('tenant_context_invalid', session.id);
  }
  let selectedWorkspace: string | null = null;
  if (tenant.workspaceId) {
    const workspaceId = UuidSchema.safeParse(tenant.workspaceId);
    if (!workspaceId.success) {
      if (options?.auditTenantDenials)
        await recordAudit({
          organizationId: selectedOrganization,
          workspaceId: null,
          actorId: session.user_id,
          action: 'tenant_context.select',
          resourceType: 'workspace',
          resourceId: null,
          decision: 'denied',
          reason: 'invalid_workspace_id',
          requestId: null,
        });
      throw new IdentityError('tenant_context_invalid');
    }
    const selected = workspaceId.data.toLowerCase();
    const permitted = memberships.some(
      (membership) =>
        membership.organization_id === selectedOrganization &&
        (membership.workspace_id === null ||
          membership.workspace_id === selected),
    );
    const [workspace] = permitted
      ? await sql<{ archived: boolean }[]>`
          select archived_at is not null as archived from allrice_workspaces
          where id=${selected} and organization_id=${selectedOrganization}
        `
      : [];
    if (!workspace || workspace.archived) {
      if (options?.auditTenantDenials)
        await recordAudit({
          organizationId: selectedOrganization,
          workspaceId: null,
          actorId: session.user_id,
          action: 'tenant_context.select',
          resourceType: 'workspace',
          resourceId: workspaceId.data,
          decision: 'denied',
          reason: 'workspace_membership_missing',
          requestId: null,
        });
      throw new IdentityError('tenant_context_invalid', session.id);
    }
    selectedWorkspace = selected;
  }
  const contractMemberships: Membership[] = memberships.map((membership) => ({
    id: membership.id,
    userId: membership.user_id,
    organizationId: membership.organization_id,
    workspaceId: membership.workspace_id,
    role: membership.role,
    active: membership.active,
  }));
  return {
    expiresAt: session.expires_at,
    context: {
      requestId: randomUUID(),
      sessionId: session.id,
      actor: { type: 'user', id: session.user_id },
      organizationId: selectedOrganization,
      workspaceId: selectedWorkspace,
      memberships: contractMemberships,
      authenticatedAt: session.created_at.toISOString(),
    },
  };
}

/** A snapshot of the original login and current scope, including on denied
 * requests. HTTP read paths and stream reauthorization use this contract. */
export async function readAuthenticatedSession(
  token: string,
  tenant?: SessionTenant,
  expectedAccountKind?: 'employee',
): Promise<RequestContext | null> {
  return (
    (await resolveSessionContext(token, tenant, expectedAccountKind))
      ?.context ?? null
  );
}

/** Keep the original login deadline at the long-lived transport boundary. */
export function readAuthenticatedStreamSession(
  token: string,
  tenant: SessionTenant,
  kind?: 'employee' | 'platform_admin',
) {
  return kind === 'platform_admin'
    ? readPlatformSession(token, getDatabase())
    : resolveSessionContext(token, tenant, kind);
}

/** Authentication is a read by default, including when a read is forwarded
 * over an internal POST. Actual mutation paths may opt into activity. */
export async function authenticateSession(
  token: string,
  tenant?: SessionTenant,
  expectedAccountKind?: 'employee',
  options?: { recordActivity?: boolean; reportAccountDisabled?: boolean },
): Promise<RequestContext | null> {
  const record = options?.recordActivity === true;
  const login = await resolveSessionContext(
    token,
    tenant,
    expectedAccountKind,
    record ? { auditTenantDenials: true } : undefined,
  );
  const context = login?.context ?? null;
  if (!context && options?.reportAccountDisabled) {
    const frozen = await readAccountDisabledLogin({ token });
    if (frozen) throw new IdentityError('account_disabled', frozen);
  }
  // An execution may hold a share lock on this login while awaiting another
  // authenticated request. Activity recording must never wait for that lock.
  if (context && record)
    await getDatabase()`
      update allrice_sessions set last_seen_at = now()
      where id = (
        select id from allrice_sessions where id = ${context.sessionId}
          and revoked_at is null and expires_at > clock_timestamp()
        for no key update skip locked
      )
    `;
  return context;
}

export async function revokeSession(token: string) {
  const sql = getDatabase();
  const [revoked] = await sql<{ id: string }[]>`
    update allrice_sessions set revoked_at = coalesce(revoked_at, now())
    where token_hash = ${hashOpaqueToken(token)}
    returning id
  `;
  return revoked?.id;
}

async function readCurrentWorkspaceWriters(
  context: RequestContext,
  workspaceIdInput: string,
  sql: postgres.Sql | postgres.TransactionSql = getDatabase(),
) {
  const workspaceId = UuidSchema.parse(workspaceIdInput);
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId !== null && context.workspaceId !== workspaceId)
  )
    throw new IdentityError('authorization_denied');
  const memberships = await sql<
    (MembershipRow & { authenticated_at: Date })[]
  >`select m.id, m.user_id, m.organization_id, m.workspace_id, m.role, m.active,
      s.created_at as authenticated_at
    from allrice_sessions s
    join allrice_users u on u.id=s.user_id and u.status='active'
    join allrice_organizations o on o.id=${context.organizationId} and o.archived_at is null
    join allrice_workspaces w on w.id=${workspaceId} and w.organization_id=o.id and w.archived_at is null
    join allrice_memberships m on m.user_id=u.id and m.organization_id=o.id
      and m.active and m.role in ('admin','member')
      and (m.workspace_id is null or m.workspace_id=w.id)
    where s.id=${UuidSchema.parse(context.sessionId)} and s.user_id=${context.actor.id}
      and s.revoked_at is null and s.expires_at>clock_timestamp()
    order by m.id`;
  const [current] = memberships;
  if (!current) throw new IdentityError('authorization_denied');
  return { workspaceId, current, memberships };
}

/** Browser execution authority is current identity state, never the membership
 * snapshot in a previously authenticated RequestContext. History remains a read. */
export async function requireCurrentWorkspaceWriteAuthority(
  context: RequestContext,
  workspaceIdInput: string,
  sql?: postgres.TransactionSql,
) {
  await readCurrentWorkspaceWriters(context, workspaceIdInput, sql);
}

/** A durable account task carries a login ID, never a membership snapshot. */
export async function readCurrentWorkspaceWriteContext(
  context: RequestContext,
  workspaceIdInput: string,
  sql?: postgres.TransactionSql,
): Promise<RequestContext> {
  const { workspaceId, current, memberships } =
    await readCurrentWorkspaceWriters(context, workspaceIdInput, sql);
  return {
    ...context,
    workspaceId,
    authenticatedAt: current.authenticated_at.toISOString(),
    memberships: memberships.map((membership) => ({
      id: membership.id,
      userId: membership.user_id,
      organizationId: membership.organization_id,
      workspaceId: membership.workspace_id,
      role: membership.role,
      active: membership.active,
    })),
  };
}
