import type postgres from 'postgres';
import type {
  ContentPrincipal,
  ReferencePublicationQuery,
} from '@allrice/contracts';
import type { ReferenceFullText } from './reference-fulltext.ts';
import type { projectReferenceRevision } from './reference-library.ts';

type Sql = postgres.Sql | postgres.TransactionSql;
type DirectorySource = Parameters<typeof projectReferenceRevision>[0];
export type PublicationPageRow = DirectorySource & {
  source_id: string;
  object_id: string;
  source_version: string;
  policy_version: string;
  revision_version: string;
  object_version: string;
  processing_version: string;
  document_id: string | null;
  document_version: string | null;
  id: string;
  created_at: Date;
  revision: number;
  file_name: string;
  manifest_digest: string;
  checksum: string;
  media_type: string;
  size_bytes: string | number;
  file_available: boolean;
  file_state: string;
  state: string;
  scope: 'personal' | 'departments' | 'company';
  department_ids: string[];
  audience_revision: number;
  publisher_name: string | null;
  purpose: string | null;
  full_text_ready: boolean;
  full_text: string | null;
  full_text_locations: Pick<ReferenceFullText, 'units' | 'tables'> | null;
  full_text_metadata: Omit<
    ReferenceFullText,
    'text' | 'units' | 'tables'
  > | null;
};

/** The policy belongs to the immutable published copy, never its origin.
 * A same-tenant reader can see a publication from another workspace. */
function authorizedPublications(
  sql: Sql,
  principal: ContentPrincipal,
  query: ReferencePublicationQuery,
) {
  return sql`
    from allrice_knowledge_sources s
    join allrice_workbench_file_policies policy on policy.reference_source_id=s.id
      and policy.organization_id=s.organization_id and policy.workspace_id=s.workspace_id
      and policy.owner_id=s.created_by
    join allrice_knowledge_revisions r on r.knowledge_source_id=s.id and r.file_object_id=policy.object_id
      and r.organization_id=s.organization_id and r.workspace_id=s.workspace_id
    join allrice_storage_objects o on o.id=r.file_object_id
      and o.organization_id=r.organization_id and o.workspace_id=r.workspace_id
    join allrice_knowledge_processing p on p.revision_id=r.id
    where r.organization_id=${principal.organizationId} and r.file_object_id is not null
      and s.publication_kind is not null and s.status='active' and s.ownership is not null
      and s.legacy_company_asset_id is null and r.legacy_company_revision_id is null and r.status='published'
      and (policy.owner_id=${principal.userId} or policy.scope='company'
        or (policy.scope='departments' and ${principal.departmentId}::uuid=any(policy.department_ids)
          and exists(select 1 from allrice_departments department
            where department.id=${principal.departmentId} and department.organization_id=policy.organization_id
              and department.archived_at is null)))
      ${query.sourceId ? sql`and s.id=${query.sourceId}` : sql``}
      ${query.category === 'mine' ? sql`and policy.owner_id=${principal.userId}` : sql``}
      ${query.category === 'company' || query.category === 'departments' ? sql`and policy.scope=${query.category}` : sql``}
  `;
}

export function publicationFileAvailable(sql: Sql) {
  return sql`(o.state='ready' and o.immutable and o.deleted_at is null
    and (o.retention_until is null or o.retention_until>clock_timestamp()))`;
}

/** Matches the document identity of prepareReferenceText, using the unique
 * (knowledge_revision_id, source_ref) key or the literal-search GIN index. */
function readyDocument(sql: Sql) {
  return sql`d.knowledge_revision_id=r.id and d.active
    and d.organization_id=r.organization_id and d.workspace_id=r.workspace_id
    and d.source_ref='file:'||o.id::text and d.checksum=o.checksum
    and d.full_text is not null and octet_length(d.full_text)>0
    and d.full_text_locations is not null and d.full_text_metadata is not null
    and p.state='ready' and ${publicationFileAvailable(sql)}`;
}

export function publicationDocumentJoin(sql: Sql) {
  return sql`left join allrice_knowledge_documents d on ${readyDocument(sql)}`;
}

export async function readPublicationPage(
  sql: Sql,
  principal: ContentPrincipal,
  query: ReferencePublicationQuery,
  pattern: string | null,
  mention: boolean,
) {
  const cursor = query.cursor;
  const seekAt = sql`date_trunc('milliseconds',r.created_at at time zone 'UTC')`;
  const before = sql`${cursor?.createdAt ?? null}::timestamptz at time zone 'UTC'`;
  return sql<PublicationPageRow[]>`
    /* materials publication directory */
    with page as materialized (
      select r.knowledge_source_id as source_id,r.id as revision_id,${seekAt} as seek_at
      ${authorizedPublications(sql, principal, query)}
      ${mention ? sql`and ${publicationFileAvailable(sql)}` : sql``}
      ${
        cursor
          ? sql`and ${seekAt}<=(${before})
        and (${seekAt}<(${before}) or r.knowledge_source_id>${cursor.sourceId})`
          : sql``
      }
      ${
        pattern
          ? sql`and (r.file_name ilike ${pattern} or s.description ilike ${pattern}
        or exists(select 1 from allrice_knowledge_documents d
          where ${readyDocument(sql)} and d.full_text ilike ${pattern}))`
          : sql``
      }
      order by seek_at desc,r.knowledge_source_id limit ${query.limit + 1}
    )
    select s.id as source_id,s.status,s.publication_kind,s.created_by,s.xmin::text as source_version,
      policy.scope,policy.department_ids,policy.revision as audience_revision,policy.xmin::text as policy_version,
      r.id,r.revision,r.created_at,r.file_name,r.definition,r.checksum as manifest_digest,r.xmin::text as revision_version,
      o.id as object_id,o.checksum,o.size_bytes,o.media_type,o.state as file_state,o.xmin::text as object_version,
      ${publicationFileAvailable(sql)} as file_available,
      p.state,p.xmin::text as processing_version
      ${
        mention
          ? sql``
          : sql`,
        s.organization_id,s.workspace_id,s.ownership,s.legacy_company_asset_id,s.publication_origin_object_id,
        r.description,p.failure,u.display_name as publisher_name,
        case when exists(select 1 from allrice_knowledge_reference_actions a
          where a.source_id=s.id and a.input->>'action'='edit') then s.description
          else coalesce(r.request_input->>'purpose',r.description) end as purpose`
      }
      ${!mention || pattern ? sql`, d.id as document_id,d.xmin::text as document_version,(d.id is not null) as full_text_ready` : sql``}
      ${!mention && pattern ? sql`, d.full_text,d.full_text_locations,d.full_text_metadata` : sql``}
    from page
    join allrice_knowledge_sources s on s.id=page.source_id
    join allrice_workbench_file_policies policy on policy.reference_source_id=s.id
    join allrice_knowledge_revisions r on r.id=page.revision_id
    join allrice_storage_objects o on o.id=r.file_object_id
    join allrice_knowledge_processing p on p.revision_id=r.id
    ${mention ? sql`` : sql`left join allrice_users u on u.id=s.created_by`}
    ${!mention || pattern ? publicationDocumentJoin(sql) : sql``}
    order by page.seek_at desc,page.source_id
  `;
}

export async function readPublicationCoverage(
  sql: Sql,
  principal: ContentPrincipal,
  query: ReferencePublicationQuery,
) {
  const [row] = await sql<
    { total: number; ready: number; fingerprint: string }[]
  >`
    /* materials publication coverage */
    select count(*)::int as total,count(*) filter (where ready)::int as ready,
      coalesce(bit_xor(hashtextextended(jsonb_build_array(id,audience_revision,state,failure,ready)::text,0)),0)::text as fingerprint
    from (
      select r.id,policy.revision as audience_revision,
        case when o.state='pending' then 'uploading' else p.state end as state,p.failure,
        exists(select 1 from allrice_knowledge_documents d where ${readyDocument(sql)}) as ready
      ${authorizedPublications(sql, principal, query)}
    ) facts
  `;
  return {
    coverage: { ready: row!.ready, unavailable: row!.total - row!.ready },
    fingerprint: row!.fingerprint,
  };
}
