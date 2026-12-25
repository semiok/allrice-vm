import {
  OrganizationFeishuChangeSchema,
  UuidSchema,
  type OrganizationFeishuApp,
  type RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data-access-error.ts';
import { withDEntryAccountReadPublication } from '../d-entry-account-host.ts';
import { encryptionKey, seal, unseal } from '../mcp-credentials.ts';
import { requireCurrentPlatformAdmin } from '../platform-authority.ts';
import { feishuMcpDeploymentEnabled } from './deployment.ts';
import {
  organizationFeishuSecretAAD,
  type OrganizationFeishuSettings,
} from './organization-apps.ts';

export class OrganizationFeishuAdministrationError extends Error {
  constructor(
    readonly code:
      | 'FEISHU_CREDENTIALS_INVALID'
      | 'FEISHU_VALIDATION_UNAVAILABLE'
      | 'FEISHU_CREDENTIALS_UNAVAILABLE'
      | 'FEISHU_APP_CHANGED'
      | 'FEISHU_APP_NOT_CONFIGURED',
  ) {
    super(code);
  }
}

function requireFeishuInstallation() {
  if (!feishuMcpDeploymentEnabled())
    throw new DataAccessError('authorization_denied');
}

async function readApp(
  sql: Sql | TransactionSql,
  organizationId: string,
): Promise<OrganizationFeishuApp> {
  const [row] = await sql<OrganizationFeishuApp[]>`
    select case when a.encrypted_app_secret is not null then a.app_id end as "appId",
      coalesce(a.enabled and a.app_id is not null and a.encrypted_app_secret is not null, false) as enabled,
      coalesce(a.revision, 0) as revision
    from allrice_organizations o
    left join allrice_organization_oauth_apps a on a.organization_id=o.id and a.provider='feishu'
    where o.id=${organizationId} and o.archived_at is null and o.slug<>'allrice-platform'`;
  if (!row) throw new DataAccessError('not_found');
  return row;
}

export async function readOrganizationFeishuApp(
  context: RequestContext,
  organizationIdInput: string,
  signal: AbortSignal = AbortSignal.timeout(5_000),
) {
  signal.throwIfAborted();
  requireFeishuInstallation();
  const sql = getDatabase();
  const organizationId = UuidSchema.parse(organizationIdInput);
  await requireCurrentPlatformAdmin(context, sql, false);
  const app = await readApp(sql, organizationId);
  signal.throwIfAborted();
  return app;
}

export async function publishOrganizationFeishuApp(
  context: RequestContext,
  organizationIdInput: string,
  signal: AbortSignal,
  send: (app: OrganizationFeishuApp) => void,
) {
  requireFeishuInstallation();
  const sql = getDatabase();
  const organizationId = UuidSchema.parse(organizationIdInput);
  return withDEntryAccountReadPublication(
    sql,
    signal,
    async (tx, publication) => {
      // The admin UI and OAuth resolver use the same organization/app order.
      await tx`select id from allrice_organizations where id=${organizationId} for share`;
      await requireCurrentPlatformAdmin(context, tx);
      const app = await readApp(tx, organizationId);
      publication.publish(() => send(app));
    },
  );
}

export async function updateOrganizationFeishuApp(
  context: RequestContext,
  organizationIdInput: string,
  input: unknown,
  options: {
    credentialsKey: string | undefined;
    verifyCredentials: (credentials: {
      appId: string;
      appSecret: string;
    }) => Promise<void>;
    signal: AbortSignal;
  },
): Promise<OrganizationFeishuApp> {
  requireFeishuInstallation();
  const organizationId = UuidSchema.parse(organizationIdInput).toLowerCase();
  const value = OrganizationFeishuChangeSchema.parse(input);
  const database = getDatabase();
  const key = () => {
    try {
      return encryptionKey(options.credentialsKey);
    } catch {
      throw new OrganizationFeishuAdministrationError(
        'FEISHU_CREDENTIALS_UNAVAILABLE',
      );
    }
  };
  const revision = value.expectedRevision + 1;
  let prepared: ReturnType<typeof seal> | undefined;
  if (value.action === 'credentials') {
    const before = await readOrganizationFeishuApp(
      context,
      organizationId,
      options.signal,
    );
    if (before.revision !== value.expectedRevision)
      throw new OrganizationFeishuAdministrationError('FEISHU_APP_CHANGED');
    const credentialKey = key();
    // Provider I/O happens before a transaction. The verified pair is bound to
    // the exact revision checked again under the organization and app locks.
    await options.verifyCredentials(value);
    prepared = seal(
      value.appSecret,
      credentialKey,
      organizationFeishuSecretAAD(organizationId, value.appId, revision),
      true,
    );
  } else {
    // Reject a stale or unauthorized issuer before taking the target lock.
    await requireCurrentPlatformAdmin(context, database, false);
  }
  options.signal.throwIfAborted();
  return database.begin(async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    const [organization] = await tx`select id from allrice_organizations
      where id=${organizationId} and archived_at is null and slug<>'allrice-platform'
      for no key update`;
    // Recheck the issuer before exposing the target or its version.
    const actor = await requireCurrentPlatformAdmin(context, tx);
    if (!organization) throw new DataAccessError('not_found');
    const [previous] = await tx<
      NonNullable<OrganizationFeishuSettings['app']>[]
    >`
      select app_id, enabled, encrypted_app_secret, revision from allrice_organization_oauth_apps
      where organization_id=${organizationId} and provider='feishu' for update`;
    if ((previous?.revision ?? 0) !== value.expectedRevision)
      throw new OrganizationFeishuAdministrationError('FEISHU_APP_CHANGED');
    options.signal.throwIfAborted();
    let appId, enabled, encrypted;
    if (value.action === 'credentials') {
      appId = value.appId;
      enabled = previous?.enabled ?? false;
      encrypted = prepared!;
    } else {
      if (!previous?.app_id || !previous.encrypted_app_secret)
        throw new OrganizationFeishuAdministrationError(
          'FEISHU_APP_NOT_CONFIGURED',
        );
      appId = previous.app_id;
      enabled = value.enabled;
      if (enabled === previous.enabled)
        return { appId, enabled, revision: previous.revision };
      if (!enabled) {
        // Keep the sealed credential recoverable without the key. The
        // disabled row's public revision immediately fences earlier writes.
        if ('sealedRevision' in previous.encrypted_app_secret)
          throw new OrganizationFeishuAdministrationError(
            'FEISHU_CREDENTIALS_UNAVAILABLE',
          );
        encrypted = {
          sealedRevision: previous.revision,
          envelope: previous.encrypted_app_secret,
        };
      } else {
        const credentialKey = key();
        try {
          const stored = previous.encrypted_app_secret;
          const disabled = 'sealedRevision' in stored ? stored : undefined;
          if (disabled && disabled.sealedRevision !== previous.revision - 1)
            throw Error('Invalid disabled credential revision');
          const secret = unseal(
            disabled?.envelope ?? stored,
            credentialKey,
            organizationFeishuSecretAAD(
              organizationId,
              appId,
              disabled?.sealedRevision ?? previous.revision,
            ),
            true,
          );
          encrypted = seal(
            secret,
            credentialKey,
            organizationFeishuSecretAAD(organizationId, appId, revision),
            true,
          );
        } catch {
          throw new OrganizationFeishuAdministrationError(
            'FEISHU_CREDENTIALS_UNAVAILABLE',
          );
        }
      }
    }
    if (previous) {
      await tx`update allrice_organization_oauth_apps
        set app_id=${appId}, encrypted_app_secret=${tx.json(encrypted)}, enabled=${enabled},
          revision=${revision}, updated_by=${actor}, updated_at=clock_timestamp()
        where organization_id=${organizationId} and provider='feishu'`;
    } else {
      await tx`insert into allrice_organization_oauth_apps
        (organization_id,provider,app_id,encrypted_app_secret,enabled,revision,updated_by)
        values (${organizationId},'feishu',${appId},${tx.json(encrypted)},${enabled},${revision},${actor})`;
    }
    await tx`insert into allrice_audit_events
      (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values (${organizationId},${actor},'organization.feishu.updated','organization_oauth_app',
        ${organizationId},'recorded','organization_feishu_configuration',${context.requestId},
        ${tx.json({ action: value.action, enabled, revision })})`;
    return { appId, enabled, revision };
  });
}
