-- Publication cursors have always used UTC timestamps with millisecond
-- precision and the source UUID to order ties.
create index knowledge_reference_publication_directory
  on allrice_knowledge_revisions (
    organization_id,
    date_trunc('milliseconds', created_at at time zone 'UTC') desc,
    knowledge_source_id
  )
  where status='published' and file_object_id is not null and legacy_company_revision_id is null;
