-- Default D-entry rollout policy to 4.0/4.2 without per-person allowlist gating.
-- 1) Update the scheduled-wake authority trigger (and include INSERT on
--    allrice_settings) so missing policy means default '4.0', upgrading from
--    '3.x' to '4.0' or deleting the row preserves existing wake plans, while
--    inserting/updating to '3.x' without selection or corrupting the policy
--    still fails closed and revokes affected plans.
-- 2) Idempotently migrate any existing persisted '3.x' rollout policy row to '4.0'.

create or replace function allrice_person_vm_wake_authority_changed()
returns trigger language plpgsql set search_path = pg_catalog as $$
declare
  fact jsonb;
  affected_person uuid;
  affected_org uuid;
  affected_workspace uuid;
  is_old_policy boolean := false;
  is_new_policy boolean := false;
  previous_default text := '4.0';
  current_default text := 'invalid';
  previous_policy jsonb := '[]';
  current_policy jsonb := '[]';
begin
  if tg_op='UPDATE' and new is not distinct from old then return null; end if;
  if tg_table_name='allrice_settings' then
    is_old_policy := tg_op <> 'INSERT'
      and old.scope_type = 'system'
      and old.scope_id is null
      and old.key = 'd_entry_rollout_policy';
    is_new_policy := tg_op <> 'DELETE'
      and new.scope_type = 'system'
      and new.scope_id is null
      and new.key = 'd_entry_rollout_policy';
    if not is_old_policy and not is_new_policy then return null; end if;

    if is_old_policy
      and jsonb_typeof(old.value) = 'object'
      and (old.value - array['revision','defaultGeneration','selections']) = '{}'::jsonb
      and jsonb_typeof(old.value->'revision') = 'string'
      and length(old.value->>'revision') >= 1
      and jsonb_typeof(old.value->'defaultGeneration') = 'string'
      and (old.value->>'defaultGeneration') in ('3.x','4.0')
      and jsonb_typeof(old.value->'selections') = 'array'
      and not exists (
        select 1 from jsonb_array_elements(old.value->'selections') item
        where jsonb_typeof(item) is distinct from 'object'
          or (item - array['organizationId','personId']) <> '{}'::jsonb
          or jsonb_typeof(item->'organizationId') is distinct from 'string'
          or jsonb_typeof(item->'personId') is distinct from 'string'
          or (item->>'organizationId') !~* '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
          or (item->>'personId') !~* '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
      )
      and not exists (
        select 1 from jsonb_array_elements(old.value->'selections') item
        group by lower(item->>'organizationId'), lower(item->>'personId')
        having count(*) > 1
      )
    then
      previous_default := old.value->>'defaultGeneration';
      previous_policy := old.value->'selections';
    else
      -- Absent or previously invalid policy: treat as potentially covering any active wake.
      previous_default := '4.0';
      previous_policy := '[]';
    end if;

    if tg_op='DELETE' then
      -- Deleting the stored policy falls back to the code default (4.0).
      current_default := '4.0';
      current_policy := '[]';
    elsif is_new_policy
      and jsonb_typeof(new.value) = 'object'
      and (new.value - array['revision','defaultGeneration','selections']) = '{}'::jsonb
      and jsonb_typeof(new.value->'revision') = 'string'
      and length(new.value->>'revision') >= 1
      and jsonb_typeof(new.value->'defaultGeneration') = 'string'
      and (new.value->>'defaultGeneration') in ('3.x','4.0')
      and jsonb_typeof(new.value->'selections') = 'array'
      and not exists (
        select 1 from jsonb_array_elements(new.value->'selections') item
        where jsonb_typeof(item) is distinct from 'object'
          or (item - array['organizationId','personId']) <> '{}'::jsonb
          or jsonb_typeof(item->'organizationId') is distinct from 'string'
          or jsonb_typeof(item->'personId') is distinct from 'string'
          or (item->>'organizationId') !~* '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
          or (item->>'personId') !~* '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
      )
      and not exists (
        select 1 from jsonb_array_elements(new.value->'selections') item
        group by lower(item->>'organizationId'), lower(item->>'personId')
        having count(*) > 1
      )
    then
      current_default := new.value->>'defaultGeneration';
      current_policy := new.value->'selections';
    else
      -- Corrupt or relocated policy row fails closed.
      current_default := 'invalid';
      current_policy := '[]';
    end if;
    -- A valid 4.0 default policy does not revoke anyone.
    if current_default='4.0' then return null; end if;
  end if;
  for fact in select distinct value from jsonb_array_elements(
    case when tg_table_name='allrice_settings' then jsonb_build_array('{}'::jsonb)
      when tg_op='INSERT' then jsonb_build_array(to_jsonb(new))
      when tg_op='DELETE' then jsonb_build_array(to_jsonb(old))
      else jsonb_build_array(to_jsonb(old),to_jsonb(new)) end)
  loop
    affected_person := (case when tg_table_name='allrice_users' then fact->>'id'
      else coalesce(fact->>'user_id',fact->>'owner_id') end)::uuid;
    affected_org := (case when tg_table_name='allrice_organizations' then fact->>'id'
      else fact->>'organization_id' end)::uuid;
    affected_workspace := (case when tg_table_name='allrice_workspaces' then fact->>'id'
      else fact->>'workspace_id' end)::uuid;
    with invalidated as (
      update person_vm_scheduled_wakes w set revoked_at=clock_timestamp(),
        state=case when w.state='waiting' then 'blocked' else w.state end,
        retry_at=null,reason='STALE_PLAN',updated_at=clock_timestamp()
      where w.revoked_at is null and w.state in ('empty','waiting','claimed')
        and (affected_person is null or w.person_id=affected_person)
        and (affected_org is null or w.organization_id=affected_org)
        and (affected_workspace is null or exists(
          select 1 from allrice_native_schedule_observation_receipts receipt
          where receipt.receipt_id=any(w.receipt_ids)
            and receipt.workspace_id=affected_workspace))
        and (tg_table_name<>'allrice_memberships' or exists(
          select 1 from allrice_native_schedule_observation_receipts receipt
          where receipt.receipt_id=any(w.receipt_ids)
            and (affected_workspace is null or receipt.workspace_id=affected_workspace)
            and not exists(select 1 from allrice_memberships member
              where member.organization_id=w.organization_id and member.user_id=w.person_id
                and member.active and member.role in ('admin','member')
                and (member.workspace_id is null or member.workspace_id=receipt.workspace_id))))
        and (tg_table_name<>'allrice_employee_instances' or exists(
          select 1 from allrice_native_schedule_observation_receipts receipt
          where receipt.receipt_id=any(w.receipt_ids)
            and receipt.employee_instance_id=(fact->>'id')::uuid))
        and (tg_table_name not in ('allrice_employee_assignments','allrice_employees',
          'allrice_platform_employee_tenant_assignments') or exists(
          select 1 from allrice_native_schedule_observation_receipts receipt
          join allrice_employee_instances i on i.id=receipt.employee_instance_id
          left join allrice_employee_assignments a on a.id=i.assignment_id
          where receipt.receipt_id=any(w.receipt_ids)
            and case tg_table_name
              when 'allrice_employee_assignments' then i.assignment_id=(fact->>'id')::uuid
              when 'allrice_employees' then a.employee_id=(fact->>'id')::uuid
              else a.employee_id=(fact->>'tenant_employee_id')::uuid and fact->>'active'='false'
            end))
        and (tg_table_name<>'allrice_settings' or (
          (previous_default='4.0' or exists(
            select 1 from jsonb_array_elements(previous_policy) selection
            where lower(selection->>'organizationId')=w.organization_id::text
              and lower(selection->>'personId')=w.person_id::text))
          and not (current_default='3.x' and exists(
            select 1 from jsonb_array_elements(current_policy) selection
            where lower(selection->>'organizationId')=w.organization_id::text
              and lower(selection->>'personId')=w.person_id::text))))
        and (tg_table_name<>'allrice_native_schedule_observation_receipts' or exists(
          select 1 from allrice_native_schedule_observation_receipts receipt
          where receipt.receipt_id=any(w.receipt_ids)
            and receipt.employee_instance_id::text=fact->>'employee_instance_id'
            and receipt.workspace_id::text=fact->>'workspace_id'
            and receipt.vm_id::text=fact->>'vm_id'
            and exists(select 1 from jsonb_array_elements_text(
              fact #> '{input_payload,invalidateReceiptIds}') invalidated(id)
              where lower(invalidated.id)=receipt.receipt_id::text)))
      returning w.*
    )
    insert into person_vm_audit
      (person_id,organization_id,vm_id,request_id,action,result,error_code,lease_epoch)
    select person_id,organization_id,vm_id,plan_id,'scheduled-wake.invalidate',
      'denied',case when tg_table_name='allrice_native_schedule_observation_receipts'
        then 'NATIVE_SCHEDULE_INVALIDATED' else 'CURRENT_AUTHORITY_CHANGED' end,
      lease_epoch from invalidated;
  end loop;
  return null;
end $$;
do $$ begin execute format('alter function %I.allrice_person_vm_wake_authority_changed() set search_path = pg_catalog, %I', current_schema(), current_schema()); end $$;

drop trigger if exists person_vm_wake_policy_changed on allrice_settings;
create trigger person_vm_wake_policy_changed after insert or delete or update of scope_type,scope_id,key,value
  on allrice_settings for each row execute function allrice_person_vm_wake_authority_changed();

-- Idempotently upgrade any existing persisted valid 3.x rollout policy to 4.0 default.
update allrice_settings
set value = jsonb_set(
      jsonb_set(value, '{defaultGeneration}', '"4.0"'::jsonb, true),
      '{revision}',
      to_jsonb('migrated-0280:' || (value->>'revision')),
      true
    ),
    updated_at = clock_timestamp()
where scope_type = 'system'
  and scope_id is null
  and key = 'd_entry_rollout_policy'
  and jsonb_typeof(value) = 'object'
  and (value - array['revision','defaultGeneration','selections']) = '{}'::jsonb
  and jsonb_typeof(value->'revision') = 'string'
  and length(value->>'revision') >= 1
  and jsonb_typeof(value->'defaultGeneration') = 'string'
  and value->>'defaultGeneration' = '3.x'
  and jsonb_typeof(value->'selections') = 'array'
  and not exists (
    select 1 from jsonb_array_elements(value->'selections') item
    where jsonb_typeof(item) is distinct from 'object'
      or (item - array['organizationId','personId']) <> '{}'::jsonb
      or jsonb_typeof(item->'organizationId') is distinct from 'string'
      or jsonb_typeof(item->'personId') is distinct from 'string'
      or (item->>'organizationId') !~* '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
      or (item->>'personId') !~* '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
  )
  and not exists (
    select 1 from jsonb_array_elements(value->'selections') item
    group by lower(item->>'organizationId'), lower(item->>'personId')
    having count(*) > 1
  );
