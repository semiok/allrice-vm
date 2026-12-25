import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { BrowserUrlSchema, type RequestContext } from '@allrice/contracts';
import { getDatabase } from './core/client.ts';

type Owner = { organizationId: string; workspaceId: string; personId: string };
const cookies = z
  .array(
    z.strictObject({
      name: z.string().min(1).max(256),
      value: z.string().max(4096),
      domain: z.string().min(1).max(253),
      path: z.string().startsWith('/').max(512),
      expires: z.number().finite(),
      sameSite: z.enum(['Strict', 'Lax', 'None']),
      httpOnly: z.literal(true),
      secure: z.literal(true),
    }),
  )
  .max(40);

const envelope = z.strictObject({
  version: z.literal(1),
  nonce: z.string().regex(/^[0-9a-f]{24}$/),
  tag: z.string().regex(/^[0-9a-f]{32}$/),
  data: z
    .string()
    .max(131072)
    .regex(/^(?:[0-9a-f]{2})+$/),
});

export function sidebarLoginOrigin(value: string) {
  const url = new URL(BrowserUrlSchema.parse(value));
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.origin.length > 512
  )
    throw Error('BROWSER_LOGIN_STATE_UNAVAILABLE');
  return url.origin;
}

function material() {
  const value = process.env.ALLRICE_BROWSER_CONTROL_KEY;
  if (!value || !/^[a-f0-9]{64}$/i.test(value))
    throw Error('BROWSER_LOGIN_STATE_UNAVAILABLE');
  return Buffer.from(value, 'hex');
}

const aad = (owner: Owner, origin: string) =>
  Buffer.from(
    JSON.stringify([
      'allrice.sidebar-browser.login.v1',
      owner.organizationId,
      owner.workspaceId,
      owner.personId,
      origin,
    ]),
  );

function eligible(origin: string, value: unknown) {
  const host = new URL(origin).hostname;
  return cookies
    .parse(value)
    .filter(
      (cookie) =>
        cookie.domain === host &&
        (cookie.expires === -1 || cookie.expires > Date.now() / 1000),
    );
}

export async function saveSidebarBrowserLogin(
  tx: TransactionSql,
  owner: Owner,
  url: string,
  value: unknown,
) {
  const origin = sidebarLoginOrigin(url);
  const state = eligible(origin, value);
  if (!state.length) return false;
  const key = material();
  const nonce = randomBytes(12);
  const bytes = Buffer.from(JSON.stringify(state));
  let sealed: z.infer<typeof envelope>;
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(owner, origin));
    sealed = envelope.parse({
      version: 1,
      nonce: nonce.toString('hex'),
      data: Buffer.concat([cipher.update(bytes), cipher.final()]).toString(
        'hex',
      ),
      tag: cipher.getAuthTag().toString('hex'),
    });
  } finally {
    key.fill(0);
    bytes.fill(0);
  }
  await tx`delete from allrice_sidebar_browser_logins where organization_id=${owner.organizationId}
    and workspace_id=${owner.workspaceId} and owner_id=${owner.personId} and expires_at<=clock_timestamp()`;
  await tx`insert into allrice_sidebar_browser_logins(organization_id,workspace_id,owner_id,origin,envelope,expires_at)
    values(${owner.organizationId},${owner.workspaceId},${owner.personId},${origin},${tx.json(sealed)},clock_timestamp()+interval '7 days')
    on conflict (organization_id,workspace_id,owner_id,origin) do update set
      envelope=excluded.envelope,last_used_at=clock_timestamp(),expires_at=excluded.expires_at`;
  return true;
}

/** The leased owner supplies the scope and URL from its frozen opening. */
export async function loadSidebarBrowserLogin(
  owner: Owner,
  url: string,
  db = getDatabase(),
) {
  const origin = sidebarLoginOrigin(url);
  const [row] = await db<{ envelope: unknown }[]>`
    update allrice_sidebar_browser_logins set last_used_at=clock_timestamp()
    where organization_id=${owner.organizationId} and workspace_id=${owner.workspaceId} and owner_id=${owner.personId}
      and origin=${origin} and expires_at>clock_timestamp() returning envelope`;
  if (!row) return [];
  const record = envelope.parse(row.envelope);
  const key = material();
  let bytes: Buffer | undefined;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(record.nonce, 'hex'),
    );
    decipher.setAAD(aad(owner, origin));
    decipher.setAuthTag(Buffer.from(record.tag, 'hex'));
    bytes = Buffer.concat([
      decipher.update(Buffer.from(record.data, 'hex')),
      decipher.final(),
    ]);
    return eligible(origin, JSON.parse(bytes.toString('utf8')));
  } finally {
    key.fill(0);
    bytes?.fill(0);
  }
}

type LoginQuery = ReturnType<typeof getDatabase> | TransactionSql;

function loginPrincipal(context: RequestContext) {
  const { actor, organizationId, workspaceId, sessionId } = context;
  if (actor.type !== 'user' || !workspaceId || !sessionId)
    throw Error('BROWSER_LOGIN_STATE_UNAVAILABLE');
  return { personId: actor.id, organizationId, workspaceId, sessionId };
}

function loginAuthority(
  db: LoginQuery,
  owner: ReturnType<typeof loginPrincipal>,
) {
  const { personId, organizationId, workspaceId, sessionId } = owner;
  return db`
    select s.id from allrice_sessions s
    join allrice_users u on u.id=s.user_id and u.status='active'
    join allrice_organizations o on o.id=${organizationId} and o.archived_at is null
    join allrice_workspaces w on w.id=${workspaceId} and w.organization_id=o.id and w.archived_at is null
    where s.id=${sessionId} and s.user_id=${personId} and s.revoked_at is null and s.expires_at>clock_timestamp()
      and exists(select 1 from allrice_memberships m where m.user_id=s.user_id and m.organization_id=o.id
        and (m.workspace_id is null or m.workspace_id=w.id) and m.active and m.role in ('admin','member'))`;
}

export async function listSidebarBrowserLogins(
  context: RequestContext,
  db: LoginQuery = getDatabase(),
) {
  const owner = loginPrincipal(context);
  const { personId, organizationId, workspaceId } = owner;
  // Authorize and read metadata in one statement. The outer row distinguishes
  // an authenticated empty list from an expired or revoked login.
  const rows = await db<{ origin: string | null; last_used_at: Date | null }[]>`
    select saved.origin,saved.last_used_at from (${loginAuthority(db, owner)}) admitted
    left join lateral (
      select origin,last_used_at from allrice_sidebar_browser_logins
      where organization_id=${organizationId} and workspace_id=${workspaceId}
        and owner_id=${personId} and expires_at>clock_timestamp()
      order by last_used_at desc,origin limit 50
    ) saved on true
    order by saved.last_used_at desc,saved.origin`;
  if (!rows.length) throw Error('BROWSER_LOGIN_STATE_UNAVAILABLE');
  return rows.flatMap(({ origin, last_used_at }) =>
    origin && last_used_at
      ? [{ origin, lastUsedAt: last_used_at.toISOString() }]
      : [],
  );
}

export function clearSidebarBrowserLogins(
  context: RequestContext,
  site: string | null,
  db = getDatabase(),
) {
  const owner = loginPrincipal(context);
  const { personId, organizationId, workspaceId } = owner;
  const origin = site ? sidebarLoginOrigin(site) : null;
  return db.begin(async (tx) => {
    const [current] = await tx`${loginAuthority(tx, owner)} for share of s`;
    if (!current) throw Error('BROWSER_LOGIN_STATE_UNAVAILABLE');
    await tx`delete from allrice_sidebar_browser_logins where organization_id=${organizationId}
      and workspace_id=${workspaceId} and owner_id=${personId} and (${origin}::text is null or origin=${origin})
      and exists(${loginAuthority(tx, owner)})`;
    return listSidebarBrowserLogins(context, tx);
  });
}
