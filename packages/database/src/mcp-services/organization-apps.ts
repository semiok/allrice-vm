import type postgres from 'postgres';
import {
  McpServiceError,
  type Envelope,
  type McpOAuthAppBinding,
} from './common.ts';

export const bplabsFeishuOrganizationId =
  '222daab2-ad2e-4629-ae24-07c2d5b5f743';
export function isBplabsFeishuOrganization(
  organizationId: string,
  slug: string,
) {
  return organizationId === bplabsFeishuOrganizationId && slug === 'bplabs';
}

export function organizationFeishuSecretAAD(
  organizationId: string,
  appId: string,
  revision: number,
) {
  return Buffer.from(
    JSON.stringify([
      'mcp-services/organization-feishu',
      organizationId.toLowerCase(),
      appId,
      revision,
    ]),
  );
}

type DisabledFeishuSecret = {
  sealedRevision: number;
  envelope: Envelope;
};

type OAuthAppRow = {
  enabled: boolean;
  app_id: string | null;
  revision: number;
  encrypted_app_secret: Envelope | DisabledFeishuSecret | null;
};
export type OrganizationFeishuSettings = {
  organizationId: string;
  slug: string;
  app: OAuthAppRow | null;
};

export async function readOrganizationFeishuSettings(
  sql: postgres.Sql | postgres.TransactionSql,
  organizationId: string,
): Promise<OrganizationFeishuSettings> {
  const [row] = await sql<
    ({ slug: string; revision: number | null } & Omit<
      OAuthAppRow,
      'revision'
    >)[]
  >`
    select o.slug, a.enabled, a.app_id, a.revision, a.encrypted_app_secret
    from allrice_organizations o
    left join allrice_organization_oauth_apps a on a.organization_id=o.id and a.provider='feishu'
    where o.id=${organizationId} and o.archived_at is null`;
  if (!row) throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
  const { slug, revision, enabled, app_id, encrypted_app_secret } = row;
  return {
    organizationId,
    slug,
    app:
      revision === null
        ? null
        : { enabled, app_id, revision, encrypted_app_secret },
  };
}

export async function lockFeishuApp(
  tx: postgres.TransactionSql,
  organizationId: string,
  binding: McpOAuthAppBinding | null,
) {
  if (!binding) throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
  // Identity owns the organization SHARE lock. Lock the optional app row via
  // a lateral read and project only the binding, even from the Web process.
  const [row] = await tx<
    {
      slug: string;
      revision: number | null;
      app_id: string | null;
      usable: boolean | null;
    }[]
  >`
    select o.slug, a.revision, a.app_id, a.usable from allrice_organizations o
    left join lateral (
      select revision, app_id, (enabled and encrypted_app_secret is not null) as usable
      from allrice_organization_oauth_apps
      where organization_id=o.id and provider='feishu' for share
    ) a on true where o.id=${organizationId} and o.archived_at is null`;
  if (
    !row ||
    (row.revision === null
      ? binding.revision !== 0 ||
        !isBplabsFeishuOrganization(organizationId, row.slug)
      : !row.usable ||
        row.app_id !== binding.appId ||
        row.revision !== binding.revision)
  )
    throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
}
