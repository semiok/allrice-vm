-- Commit hints for routing preparation. Keep the raw A3 admission channel
-- and the authoritative writer/permission checks independent of this feed.
create or replace function allrice_d_entry_authority_changed()
returns trigger language plpgsql set search_path=pg_catalog as $$
declare fact jsonb;
begin
  if tg_op='UPDATE' then
    if new is not distinct from old then return null; end if;
    if tg_table_name='person_virtual_machines' then
      -- Permit counters, idle revisions and activity timestamps are not route
      -- changes. Keep physical state and the semantic A3 source/revoke/round.
      if row(new.person_id,new.organization_id,new.vm_id,new.instance_id,
             new.lease_epoch,new.phase,new.disk_retained,new.native_created,
             new.lease_owner,new.lease_expires_at,new.egress_receipt,
             new.gateway_ports,new.holds,new.admission_state->'sourceId',
             new.admission_state->'binding',new.admission_state->'revoked',
             new.admission_state#>'{round,lease}',new.admission_state#>'{round,frozen}',
             new.admission_state#>'{round,released}',new.admission_state#>'{round,stop}')
         is not distinct from
         row(old.person_id,old.organization_id,old.vm_id,old.instance_id,
             old.lease_epoch,old.phase,old.disk_retained,old.native_created,
             old.lease_owner,old.lease_expires_at,old.egress_receipt,
             old.gateway_ports,old.holds,old.admission_state->'sourceId',
             old.admission_state->'binding',old.admission_state->'revoked',
             old.admission_state#>'{round,lease}',old.admission_state#>'{round,frozen}',
             old.admission_state#>'{round,released}',old.admission_state#>'{round,stop}') then return null;
      end if;
    elsif tg_table_name='allrice_d_entry_account_hosts' then
      if row(new.person_id,new.organization_id,new.vm_id,new.instance_id,
             new.lease_epoch,new.generation,new.phase,new.job_id,new.stop_reason,
             new.stop_id,new.stop_freeze_owner,new.stop_dispatched)
         is not distinct from
         row(old.person_id,old.organization_id,old.vm_id,old.instance_id,
             old.lease_epoch,old.generation,old.phase,old.job_id,old.stop_reason,
             old.stop_id,old.stop_freeze_owner,old.stop_dispatched) then return null;
      end if;
    end if;
  end if;

  -- Emit each old and new scope. PostgreSQL folds identical payloads within
  -- the transaction; neither the previous nor the current row leaves PG.
  for fact in select value from jsonb_array_elements(
    case when tg_op='INSERT' then jsonb_build_array(to_jsonb(new))
      when tg_op='DELETE' then jsonb_build_array(to_jsonb(old))
      else jsonb_build_array(to_jsonb(old),to_jsonb(new)) end)
  loop
    if tg_table_name='allrice_settings' and not (
      fact->>'scope_type'='system' and fact->>'scope_id' is null
      and fact->>'key' in ('d_entry_rollout_policy','d_entry_account_cutover')) then
      continue;
    end if;
    perform pg_notify('allrice_d_entry_authority', jsonb_build_object(
      'schema',tg_table_schema,'table',tg_table_name,'id',fact->>'id',
      'organizationId',fact->>'organization_id','workspaceId',fact->>'workspace_id',
      'personId',coalesce(fact->>'person_id',fact->>'user_id',fact->>'owner_id'),
      'scopeKind',fact->>'scope_kind','subjectId',fact->>'subject_id')::text);
  end loop;
  return null;
end $$;
do $$ begin execute format('alter function %I.allrice_d_entry_authority_changed() set search_path = pg_catalog, %I', current_schema(), current_schema()); end $$;

drop trigger allrice_d_entry_chat_changed on allrice_chat_sessions;
create trigger allrice_d_entry_chat_changed
  after delete or update of archived_at,owner_id,organization_id,workspace_id,
    employee_instance_id,employee_assignment_id,employee_version_id,
    visibility,execution_generation
  on allrice_chat_sessions for each row execute function allrice_d_entry_authority_changed();

create trigger allrice_d_entry_vm_route_changed
  after insert or delete or update of person_id,organization_id,vm_id,instance_id,
    lease_epoch,phase,disk_retained,native_created,lease_owner,lease_expires_at,
    egress_receipt,gateway_ports,holds,admission_state
  on person_virtual_machines for each row execute function allrice_d_entry_authority_changed();

create trigger allrice_d_entry_host_route_changed
  after insert or delete or update of person_id,organization_id,vm_id,instance_id,
    lease_epoch,generation,phase,job_id,stop_reason,stop_id,stop_freeze_owner,stop_dispatched
  on allrice_d_entry_account_hosts for each row execute function allrice_d_entry_authority_changed();

create trigger allrice_d_entry_a2_freeze_changed after insert or update or delete
  on allrice_d_entry_a2_revocation_freezes
  for each row execute function allrice_d_entry_authority_changed();
