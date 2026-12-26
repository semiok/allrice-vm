import { platformAdminEmails } from '@allrice/contracts/deployment';
import type postgres from 'postgres';
import { UuidSchema, type RequestContext } from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';

type Sql = ReturnType<typeof getDatabase> | postgres.TransactionSql;
type Principal = Pick<RequestContext, 'actor'>;

function platformAdminEmail(email: string) {
  return platformAdminEmails().has(email.toLowerCase());
}

/** Platform administration is independent of a tenant's historical role. */
export async function isPlatformAdmin(context: Principal, sql?: Sql) {
  if (context.actor.type !== 'user') return false;
  const db = sql ?? getDatabase();
  const [user] = await db<{ email: string }[]>`
    select email from allrice_users where id=${context.actor.id} and status='active'
  `;
  return !!user && platformAdminEmail(user.email);
}

export async function requirePlatformAdmin(context: Principal, sql?: Sql) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  if (!(await isPlatformAdmin(context, sql)))
    throw new DataAccessError('authorization_denied');
  return context.actor.id;
}

/** Current administration requires a live login, including callers that retained
 * an old RequestContext. Read callers use snapshot reads; publication retains
 * both share locks to order against session revocation/user disablement. */
export async function requireCurrentPlatformAdmin(
  context: RequestContext,
  sql: Sql = getDatabase(),
  lock = true,
) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const actor = context.actor.id;
  const [session] = await sql`
    with person as materialized (
      select id,email from allrice_users where id=${actor} and status='active'
      ${lock ? sql`for share` : sql``}
    )
    select s.id,u.email from person u
    join allrice_sessions s on s.user_id=u.id
    where s.id=${UuidSchema.parse(context.sessionId)}
      and s.revoked_at is null and s.expires_at>clock_timestamp()
    ${lock ? sql`for share of s` : sql``}`;
  // Use the email from this current session/user read. Publication additionally
  // locks that version until its transaction finishes.
  if (!session || !platformAdminEmail(session.email))
    throw new DataAccessError('authorization_denied');
  return actor;
}

export async function lockCurrentPlatformAdminSession(
  context: RequestContext,
  tx: postgres.TransactionSql,
) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const checkedAt = performance.now();
  // Password changes lock the user before revoking its sessions.
  const [login] = await tx<{ email: string; remaining_ms: number }[]>`
    with actor as materialized (
      select id,email from allrice_users
      where id=${context.actor.id} and status='active' for share
    )
    select actor.email, (1000 * extract(epoch from (s.expires_at - clock_timestamp())))::float8 as remaining_ms
    from actor join lateral (
      select s.expires_at from allrice_sessions s where s.user_id=actor.id
        and s.id=${UuidSchema.parse(context.sessionId)} and s.revoked_at is null
        and s.expires_at>clock_timestamp() for share of s
    ) s on true`;
  if (!login || !platformAdminEmail(login.email))
    throw new DataAccessError('authorization_denied');
  return checkedAt + login.remaining_ms;
}
