-- Record the verified Guest artifact only when a new native birth is observed.
-- The 0262 row-wide immutable trigger covers this field. Existing origins
-- keep NULL and can only be qualified by independent historical evidence.
alter table allrice_d_entry_employee_sessions add column birth_artifact jsonb
  check (birth_artifact is null or (
    jsonb_typeof(birth_artifact) = 'object'
    and birth_artifact - 'birthGeneration' - 'artifactId' = '{}'::jsonb
    and coalesce(jsonb_typeof(birth_artifact->'birthGeneration') = 'string'
      and length(birth_artifact->>'birthGeneration') <= 240
      and birth_artifact->>'birthGeneration' ~ '^dsh-[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.-]+)?-[a-f0-9]{7}$', false)
    and coalesce(jsonb_typeof(birth_artifact->'artifactId') = 'string'
      and birth_artifact->>'artifactId' ~ '^sha256:[a-f0-9]{64}$', false)
  ));

-- Release inventory probes these two facts per retained delegated root claim.
create index allrice_audit_events_d_entry_root_handoff
  on allrice_audit_events (organization_id, resource_id, action)
  where resource_type = 'chat_session'
    and action in ('d_entry_root.unsent', 'd_entry_root.recover');
