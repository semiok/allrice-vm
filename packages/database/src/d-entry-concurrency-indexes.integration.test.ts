import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from './employees/employee-config.ts';
import { ensureBootstrapPortalPrincipal, createSession } from './identity.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { teamTaskPluginSettingKey } from './team-task-plugin.ts';
import { readDEntryBacklogWakeBatch } from './d-entry-task-queue/wakeups.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  'Actual Total Time'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
};

type ExplainSummary = {
  executionTimeMs: number;
  sharedBlocks: number;
  indexes: string[];
  indexNodes: {
    indexName: string;
    nodeType: string;
    indexCond?: string;
    filter?: string;
  }[];
  seqScanTables: string[];
  sortNodes: number;
};

const MIGRATION_0279_INDEXES = [
  'allrice_d_entry_task_queue_delegation_lead',
  'allrice_d_entry_task_queue_delegation_run',
  'allrice_d_entry_task_queue_team_return_lead',
  'allrice_d_entry_task_queue_queued_dispatch',
  'allrice_d_entry_task_queue_session_queued',
  'allrice_d_entry_task_queue_native_message',
  'allrice_model_gateway_calls_run',
  'allrice_d_entry_business_run_origins_vm',
  'allrice_run_events_scheduled_message_ids',
] as const;

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const result: PlanNode[] = [root];
  for (const child of root.Plans ?? []) result.push(...collectPlanNodes(child));
  return result;
}

function summarizeExplain(json: unknown): ExplainSummary {
  const rows = json as [{ Plan: PlanNode; 'Execution Time': number }];
  const plan = rows[0]!.Plan;
  const nodes = collectPlanNodes(plan);
  const indexes = [
    ...new Set(
      nodes
        .map((n) => n['Index Name'])
        .filter((name): name is string => typeof name === 'string'),
    ),
  ];
  const indexNodes = nodes
    .filter((n) => typeof n['Index Name'] === 'string')
    .map((n) => ({
      indexName: n['Index Name']!,
      nodeType: n['Node Type'],
      ...(n['Index Cond'] ? { indexCond: n['Index Cond'] } : {}),
      ...(n.Filter ? { filter: n.Filter } : {}),
    }));
  const seqScanTables = [
    ...new Set(
      nodes
        .filter((n) => n['Node Type'] === 'Seq Scan')
        .map((n) => n['Relation Name'])
        .filter((name): name is string => typeof name === 'string'),
    ),
  ];
  const sortNodes = nodes.filter((n) => n['Node Type'] === 'Sort').length;
  return {
    executionTimeMs: rows[0]!['Execution Time'],
    sharedBlocks:
      (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
    indexes,
    indexNodes,
    seqScanTables,
    sortNodes,
  };
}

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  '0279_d_entry_concurrency_indexes migration and real-PG EXPLAIN verification',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    }, 120_000);

    afterAll(async () => {
      try {
        await fixture?.close();
      } finally {
        vi.restoreAllMocks();
      }
    }, 30_000);

    it('applies 0279 idempotently and registers every expected concurrency index', async () => {
      const migrationPath = fileURLToPath(
        new URL(
          '../migrations/0279_d_entry_concurrency_indexes.sql',
          import.meta.url,
        ),
      );
      const sqlText = await readFile(migrationPath, 'utf8');

      // Re-running 0279 directly must succeed idempotently via CREATE INDEX IF NOT EXISTS.
      await fixture.db.unsafe(sqlText);

      const rows = await fixture.db<{ indexname: string }[]>`
        select indexname
        from pg_indexes
        where schemaname = current_schema()
          and indexname = any(${[...MIGRATION_0279_INDEXES]}::text[])
        order by indexname`;
      expect(rows.map((r) => r.indexname)).toEqual(
        [...MIGRATION_0279_INDEXES].sort(),
      );
    });

    it('hits the 0279 indexes with zero Seq Scan on 5,000+ historical rows and beats pre-index plans', async () => {
      const { db } = fixture;
      const slug = randomUUID().slice(0, 8);
      const principal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: `idx-bench-${slug}`,
          organizationName: `Index bench org ${slug}`,
          workspaceSlug: `ws-${slug}`,
          workspaceName: `Index bench workspace ${slug}`,
          email: `idx-bench-${slug}@example.test`,
          displayName: `Index bench user ${slug}`,
          role: 'member',
        },
        db,
      );
      const login = await createSession(principal.user.id);
      const [sessionRow] = await db<{ id: string }[]>`
        select id from allrice_sessions where user_id = ${principal.user.id} limit 1`;
      const loginSessionId = sessionRow!.id;
      const organizationId = principal.organizationId;
      const workspaceId = principal.workspaceId;
      const personId = principal.user.id;
      const vmId = randomUUID();
      await db`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,disk_retained,native_created,egress_receipt)
        values (${personId},${organizationId},${vmId},${randomUUID()},1,'running','warm',true,true,'{}'::jsonb)`;

      // Seed two employee instances (lead + colleague) so delegation/team-return joins match real data.
      async function seedEmployee(label: string) {
        const employeeId = randomUUID();
        const versionId = randomUUID();
        const assignmentId = randomUUID();
        const threadId = randomUUID();
        const manifest = employeeManifest({
          key: `idx-${label.toLowerCase()}-${slug}`,
          name: label,
          description: `${label} index benchmark employee`,
          role: 'Benchmark collaborator',
        });
        await db`insert into allrice_employees
          (id,organization_id,workspace_id,employee_key,name)
          values (${employeeId},${organizationId},${workspaceId},${manifest.key},${manifest.name})`;
        await db`insert into allrice_employee_versions
          (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,
           description,manifest,provider_snapshot,skill_version_ids,config_checksum)
          values (${versionId},${organizationId},${workspaceId},${employeeId},1,
            ${manifest.name},${manifest.provider.model},${manifest.systemPrompt},
            ${db.json(manifest.capabilities)},${manifest.description},${db.json(manifest)},
            ${db.json(manifest.provider)},'[]',${employeeManifestChecksum(manifest)})`;
        await db`insert into allrice_employee_assignments
          (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,active,is_default)
          values (${assignmentId},${organizationId},${workspaceId},${employeeId},${versionId},${personId},true,${label === 'Lead'})`;
        await db`insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,profile)
          values (${assignmentId},${organizationId},${workspaceId},${personId},${assignmentId},'general',${versionId},${db.json({ name: label })})`;
        await db`insert into allrice_chat_sessions
          (id,organization_id,workspace_id,owner_id,title,visibility,employee_assignment_id,employee_version_id,employee_instance_id,execution_generation)
          values (${threadId},${organizationId},${workspaceId},${personId},${label},'private',${assignmentId},${versionId},${assignmentId},'4.0')`;
        const presetId = `allrice-employee-${assignmentId}-r1-${versionId}`;
        const nativeWorkspaceId = `ws-${slug}`;
        await db`insert into allrice_d_entry_employee_presets
          (id,organization_id,workspace_id,person_id,employee_instance_id,employee_revision,employee_version_id,instructions)
          values (${presetId},${organizationId},${workspaceId},${personId},${assignmentId},1,${versionId},'instructions')`;
        await db`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${threadId},${randomUUID()},${vmId},${nativeWorkspaceId},${presetId})`;
        const nativeSessionId = `native-${label.toLowerCase()}-${slug}`;
        await db`insert into allrice_d_entry_employee_sessions
          (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,native_workspace_id,cwd,preset_id,parent_native_session_id)
          values (${vmId},${nativeSessionId},${organizationId},${workspaceId},${personId},${assignmentId},${threadId},${nativeWorkspaceId},${'/work/employees/' + assignmentId},${presetId},null)`;
        return {
          employeeId,
          versionId,
          instanceId: assignmentId,
          threadId,
          nativeSessionId,
        };
      }

      const leadEmp = await seedEmployee('Lead');
      const colleagueEmp = await seedEmployee('Colleague');

      const grantEpoch = randomUUID();
      await db`insert into allrice_settings(scope_type,scope_id,key,value)
        values ('user',${personId},${teamTaskPluginSettingKey({ organizationId, personId })},${db.json(
          {
            installed: true,
            grants: [
              {
                workspaceId,
                employeeInstanceId: leadEmp.instanceId,
                epoch: grantEpoch,
              },
            ],
          },
        )})`;

      await db`insert into allrice_d_entry_task_quotas(person_id,active_limit,next_position)
        values (${personId},4,6000)`;

      // 1) Seed 5,000 terminal prompt tasks + 1 team-return lead + 1 delegation member
      //    + 1 queued dispatchable task + 1 schedule task with native_message_id.
      const leadTaskId = randomUUID();
      const targetNativeMsgId = `sched-msg-${slug}`;
      const queuedTaskId = randomUUID();
      const targetDelegationId = randomUUID();

      await db`
        insert into allrice_d_entry_task_queue (
          id, position, dispatch_position, person_id, organization_id, workspace_id,
          employee_instance_id, thread_id, vm_id, native_session_id, source, request_id,
          login_session_id, input, state, native_message_id, native_cursor
        )
        select
          gen_random_uuid(),
          gs,
          gs,
          ${personId},
          ${organizationId},
          ${workspaceId},
          ${leadEmp.instanceId},
          ${leadEmp.threadId},
          ${vmId},
          ${leadEmp.nativeSessionId},
          'prompt',
          'hist-req-' || gs::text,
          ${loginSessionId},
          jsonb_build_object('request', jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'history')))),
          'succeeded',
          'hist-msg-' || gs::text,
          gs
        from generate_series(1, 5000) as gs`;

      // Seed 500 historical delegation rows across other lead sessions so the planner
      // distinguishes per-lead lookup from scanning every delegation of the account.
      await db`
        insert into allrice_d_entry_task_queue (
          id, position, dispatch_position, person_id, organization_id, workspace_id,
          employee_instance_id, thread_id, vm_id, native_session_id, source, request_id,
          login_session_id, input, state, native_message_id, native_cursor
        )
        select
          gen_random_uuid(),
          5000 + gs,
          5000 + gs,
          ${personId},
          ${organizationId},
          ${workspaceId},
          ${colleagueEmp.instanceId},
          ${colleagueEmp.threadId},
          ${vmId},
          ${colleagueEmp.nativeSessionId},
          'delegation',
          'other-del-' || gs::text,
          ${loginSessionId},
          jsonb_build_object(
            'delegation', jsonb_build_object('runId', gen_random_uuid()::text, 'nativeSessionId', 'other-lead-' || gs::text, 'callId', 'call-' || gs::text),
            'request', jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'other delegation')))
          ),
          'succeeded',
          'other-del-msg-' || gs::text,
          5000 + gs
        from generate_series(1, 500) as gs`;

      // Seed 1,000 queued rows under another tenant/person so reserve()'s incoming anti-join
      // proves allrice_d_entry_task_queue_session_queued avoids scanning all tenants' queued rows.
      const otherPrincipal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: `idx-other-${slug}`,
          organizationName: `Index other org ${slug}`,
          workspaceSlug: `ws-other-${slug}`,
          workspaceName: `Index other workspace ${slug}`,
          email: `idx-other-${slug}@example.test`,
          displayName: `Index other user ${slug}`,
          role: 'member',
        },
        db,
      );
      await createSession(otherPrincipal.user.id);
      const [otherSessionRow] = await db<{ id: string }[]>`
        select id from allrice_sessions where user_id = ${otherPrincipal.user.id} limit 1`;
      await db`insert into allrice_d_entry_task_quotas(person_id,active_limit,next_position)
        values (${otherPrincipal.user.id},4,2000)`;
      await db`
        insert into allrice_d_entry_task_queue (
          id, position, dispatch_position, person_id, organization_id, workspace_id,
          employee_instance_id, thread_id, vm_id, native_session_id, source, request_id,
          login_session_id, input, state
        )
        select
          gen_random_uuid(),
          gs,
          gs,
          ${otherPrincipal.user.id},
          ${otherPrincipal.organizationId},
          ${otherPrincipal.workspaceId},
          gen_random_uuid(),
          gen_random_uuid(),
          gen_random_uuid(),
          'other-queued-session-' || gs::text,
          'prompt',
          'other-queued-req-' || gs::text,
          ${otherSessionRow!.id},
          jsonb_build_object('request', jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'text', 'text', 'queued elsewhere')))),
          'queued'
        from generate_series(1, 1000) as gs`;

      // Target team-return lead + colleague delegation + queued task + scheduled receipt row.
      await db`
        insert into allrice_d_entry_task_queue (
          id, position, dispatch_position, person_id, organization_id, workspace_id,
          employee_instance_id, thread_id, vm_id, native_session_id, source, request_id,
          login_session_id, input, state, native_message_id, native_cursor
        ) values (
          ${leadTaskId}, 5900, 5900, ${personId}, ${organizationId}, ${workspaceId},
          ${leadEmp.instanceId}, ${leadEmp.threadId}, ${vmId}, ${leadEmp.nativeSessionId},
          'prompt', 'lead-req', ${loginSessionId},
          ${db.json({ request: { content: [{ type: 'text', text: 'lead prompt' }] } })},
          'succeeded', 'lead-msg-1', 5900
        ), (
          ${targetDelegationId}, 5901, 5901, ${personId}, ${organizationId}, ${workspaceId},
          ${colleagueEmp.instanceId}, ${colleagueEmp.threadId}, ${vmId}, ${colleagueEmp.nativeSessionId},
          'delegation', 'del-req-target', ${loginSessionId},
          ${db.json({
            delegation: {
              runId: leadTaskId,
              nativeSessionId: leadEmp.nativeSessionId,
              callId: 'call-target',
            },
            teamReturnAuthorization: { grantEpoch },
            request: { content: [{ type: 'text', text: 'delegate task' }] },
          })},
          'succeeded', 'del-msg-target', 5901
        ), (
          ${queuedTaskId}, 5902, 5902, ${personId}, ${organizationId}, ${workspaceId},
          ${leadEmp.instanceId}, ${leadEmp.threadId}, ${vmId}, ${leadEmp.nativeSessionId},
          'prompt', 'queued-req-1', ${loginSessionId},
          ${db.json({ request: { content: [{ type: 'text', text: 'queued work' }] } })},
          'queued', null, null
        ), (
          ${randomUUID()}, 5903, 5903, ${personId}, ${organizationId}, ${workspaceId},
          ${leadEmp.instanceId}, ${leadEmp.threadId}, ${vmId}, ${leadEmp.nativeSessionId},
          'schedule', 'sched-req-1', null,
          ${db.json({ request: { content: [{ type: 'text', text: 'scheduled' }] } })},
          'succeeded', ${targetNativeMsgId}, 5903
        )`;

      // 2) Seed 5,000 settled model gateway calls + 5,000 attempts (plus 200 open attempts
      //    across other runs) + 1 target unsettled run call.
      const targetModelRunId = randomUUID();
      await db`
        with seeded_calls as (
          insert into allrice_model_gateway_calls (
            id, native_key, person_id, organization_id, binding, request_digest
          )
          select
            gen_random_uuid(),
            'hist-call-' || gs::text,
            ${personId},
            ${organizationId},
            jsonb_build_object('execution', jsonb_build_object('runId', gen_random_uuid()::text)),
            'sha256:' || lpad(to_hex(gs), 64, '0')
          from generate_series(1, 5000) as gs
          returning id
        ),
        numbered_calls as (
          select id, row_number() over () as rn from seeded_calls
        )
        insert into allrice_model_gateway_attempts (
          id, call_id, person_id, owner_id, kind, protocol, receipt, closed_at
        )
        select
          gen_random_uuid(),
          id,
          ${personId},
          'worker-hist',
          'model',
          'openai-responses',
          case when rn <= 200 then null else '{"outcome":"completed"}'::jsonb end,
          case when rn <= 200 then null else now() end
        from numbered_calls`;

      const targetCallId = randomUUID();
      await db`
        insert into allrice_model_gateway_calls (
          id, native_key, person_id, organization_id, binding, request_digest
        ) values (
          ${targetCallId}, 'target-call', ${personId}, ${organizationId},
          ${db.json({ execution: { runId: targetModelRunId } })},
          ${'sha256:' + 'a'.repeat(64)}
        )`;
      await db`
        insert into allrice_model_gateway_attempts (
          id, call_id, person_id, owner_id, kind, protocol
        ) values (
          ${randomUUID()}, ${targetCallId}, ${personId}, 'worker-1', 'model', 'openai-responses'
        )`;

      // 3) Seed 5,000 runs + allrice_d_entry_business_run_origins + 5,000 allrice_run_events.
      const targetVmRunId = randomUUID();
      const targetOriginVmId = randomUUID();
      const targetOriginThreadId = randomUUID();
      const targetOriginRootSession = `root-${slug}`;
      const targetSchedMsgId = `sched-turn-msg-${slug}`;

      await db`
        with seeded_runs as (
          insert into allrice_runs (
            id, organization_id, workspace_id, owner_id, state, visibility
          )
          select
            gen_random_uuid(),
            ${organizationId},
            ${workspaceId},
            ${personId},
            'succeeded',
            'private'
          from generate_series(1, 5000) as gs
          returning id
        ),
        numbered_runs as (
          select id, row_number() over () as rn from seeded_runs
        ),
        seeded_origins as (
          insert into allrice_d_entry_business_run_origins (run_id, origin)
          select
            id,
            jsonb_build_object(
              'employee', jsonb_build_object(
                'rootNativeSessionId', 'other-root-' || rn::text,
                'session', jsonb_build_object(
                  'vmId', gen_random_uuid()::text,
                  'threadId', gen_random_uuid()::text
                )
              )
            )
          from numbered_runs
        )
        insert into allrice_run_events (
          id, organization_id, workspace_id, run_id, sequence, event_type, payload
        )
        select
          gen_random_uuid(),
          ${organizationId},
          ${workspaceId},
          id,
          seq_n,
          case when seq_n = 1 and rn % 5 = 0 then 'step.started' else 'harness.native' end,
          case when seq_n = 1 and rn in (5, 10, 15, 20, 25)
            then jsonb_build_object(
              'scheduledMessageIds', jsonb_build_array('other-sched-' || rn::text),
              'accountScheduleTurn', '1',
              'accountScheduleContributors', jsonb_build_array(jsonb_build_object('messageId', 'other-sched-' || rn::text))
            )
            else jsonb_build_object('kind', 'ordinary')
          end
        from numbered_runs
        cross join generate_series(1, 2) as seq_n`;

      await db`
        insert into allrice_runs (id, organization_id, workspace_id, owner_id, state, visibility)
        values (${targetVmRunId}, ${organizationId}, ${workspaceId}, ${personId}, 'succeeded', 'private')`;
      await db`
        insert into allrice_d_entry_business_run_origins (run_id, origin)
        values (${targetVmRunId}, ${db.json({
          employee: {
            rootNativeSessionId: targetOriginRootSession,
            session: {
              vmId: targetOriginVmId,
              threadId: targetOriginThreadId,
            },
          },
        })})`;
      await db`
        insert into allrice_run_events (id, organization_id, workspace_id, run_id, sequence, event_type, payload)
        values (
          ${randomUUID()}, ${organizationId}, ${workspaceId}, ${targetVmRunId}, 1, 'step.started',
          ${db.json({
            scheduledMessageIds: [targetSchedMsgId],
            accountScheduleTurn: '1',
            accountScheduleContributors: [{ messageId: targetSchedMsgId }],
          })}
        )`;

      await db`analyze allrice_d_entry_task_queue`;
      await db`analyze allrice_model_gateway_calls`;
      await db`analyze allrice_model_gateway_attempts`;
      await db`analyze allrice_runs`;
      await db`analyze allrice_d_entry_business_run_origins`;
      await db`analyze allrice_run_events`;

      const runQueries = async (runner: typeof db) => {
        const q1 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select 1 from allrice_d_entry_task_queue q
          where q.source='delegation'
            and q.thread_id=${colleagueEmp.threadId}
            and q.native_session_id=${colleagueEmp.nativeSessionId}
            and q.employee_instance_id=${colleagueEmp.instanceId}
            and q.workspace_id=${workspaceId}
            and q.vm_id=${vmId}
            and q.person_id=${personId}
            and q.organization_id=${organizationId}
            and q.input->>'teamReturnToLead' is distinct from 'true'
            and q.input->'delegation'->>'nativeSessionId'=${leadEmp.nativeSessionId}
          limit 1`;

        const q2 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select q.id, q.state
          from allrice_d_entry_task_queue q
          where q.person_id=${personId}
            and q.organization_id=${organizationId}
            and q.vm_id=${vmId}
            and q.source='delegation'
            and q.input->>'teamReturnToLead' is distinct from 'true'
            and q.input->'delegation'->>'nativeSessionId'=${leadEmp.nativeSessionId}
          order by q.position desc`;

        const q3 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select lead.id
          from allrice_d_entry_task_queue lead
          join allrice_d_entry_task_queue member
            on member.person_id=lead.person_id
            and member.organization_id=lead.organization_id
            and member.vm_id=lead.vm_id
            and member.source='delegation'
            and member.employee_instance_id<>lead.employee_instance_id
            and member.login_session_id=lead.login_session_id
            and member.input->'delegation'->>'runId'=lead.id::text
            and member.input->'delegation'->>'nativeSessionId'=lead.native_session_id
          where lead.person_id=${personId}
            and lead.organization_id=${organizationId}
            and lead.vm_id=${vmId}
            and lead.source='prompt'
            and (lead.state='succeeded' or (lead.state='failed' and exists (
              select 1 from allrice_runs r where r.id=lead.id and r.state='failed'
                and r.owner_id=lead.person_id and r.organization_id=lead.organization_id
                and r.workspace_id=lead.workspace_id
            )))
            and lead.input->>'teamReturnDismissed' is distinct from 'true'
            and lead.native_message_id is not null
            and not exists (
              select 1 from allrice_d_entry_task_queue returned
              where returned.person_id=lead.person_id
                and returned.organization_id=lead.organization_id
                and returned.source='delegation'
                and returned.native_session_id=lead.native_session_id
                and returned.input->'delegation'->>'runId'=lead.id::text
                and returned.input->>'teamReturnToLead'='true'
            )
          group by lead.id`;

        const statusBatchIds = [
          targetDelegationId,
          ...Array.from({ length: 7 }, () => randomUUID()),
        ];
        const qSidebar = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select state, native_message_id, native_receipt_id, input
          from allrice_d_entry_task_queue
          where thread_id=${leadEmp.threadId}
            and vm_id=${vmId}
            and native_session_id=${leadEmp.nativeSessionId}
          order by position desc limit 1`;

        const q3StatusBatch = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select id, state, workspace_id, employee_instance_id, thread_id,
            native_session_id, request_id, native_message_id, input->'delegation' as delegation
          from allrice_d_entry_task_queue
          where id=any(${statusBatchIds}::uuid[])
            and source='delegation'
            and vm_id=${vmId}
            and organization_id=${organizationId}
            and person_id=${personId}`;

        const q4 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select q.id from allrice_d_entry_task_queue q
          where q.person_id=${personId}
            and q.organization_id=${organizationId}
            and q.vm_id=${vmId}
            and q.source<>'goal'
            and q.state='queued'
            and q.eligible_at<=clock_timestamp()
            and not exists (
              select 1 from allrice_d_entry_task_queue incoming
              where incoming.vm_id=q.vm_id
                and incoming.native_session_id=q.native_session_id
                and (
                  incoming.state in ('reserved','dispatching','running','recovering','uncertain')
                  or (incoming.state='queued' and incoming.position<q.position
                    and (incoming.source<>'goal' or incoming.native_message_id is not null
                      or incoming.checkpoint is not null))
                )
            )
          order by q.dispatch_position limit 1`;

        const q5 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select id from allrice_d_entry_task_queue
          where person_id=${personId}
            and organization_id=${organizationId}
            and id<>${leadTaskId}
            and (
              native_message_id=any(${[targetNativeMsgId]}::text[])
              or (source='schedule' and request_id=any(${[targetNativeMsgId]}::text[]))
            )
          limit 1 for share`;

        const q6 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select 1 from allrice_model_gateway_attempts a
          join allrice_model_gateway_calls c on c.id=a.call_id
          where c.organization_id=${organizationId}
            and c.person_id=${personId}
            and c.binding->'execution'->>'runId'=${targetModelRunId}
            and a.closed_at is null`;

        const q7 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select r.id from allrice_d_entry_business_run_origins o
          join allrice_runs r on r.id=o.run_id
          where r.organization_id=${organizationId}
            and r.owner_id=${personId}
            and r.workspace_id=${workspaceId}
            and o.origin->'employee'->'session'->>'vmId'=${targetOriginVmId}
            and o.origin->'employee'->'session'->>'threadId'=${targetOriginThreadId}
            and o.origin->'employee'->'rootNativeSessionId'=${targetOriginRootSession}
          limit 1`;

        const q7HostTools = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select r.id from allrice_d_entry_business_run_origins o
          join allrice_runs r on r.id=o.run_id
          where r.organization_id=${organizationId}
            and r.owner_id=${personId}
            and o.origin->'employee'->'session'->>'vmId'=${targetOriginVmId}
          limit 1`;

        const q8 = await runner<{ 'QUERY PLAN': unknown }[]>`
          explain (analyze, buffers, format json)
          select e.id
          from allrice_run_events e
          join allrice_runs r on r.id=e.run_id
          where e.organization_id=${organizationId}
            and r.owner_id=${personId}
            and e.event_type='step.started'
            and e.payload->'scheduledMessageIds' ?| ${[targetSchedMsgId]}::text[]
            and e.run_id<>${leadTaskId}
          limit 1`;

        return {
          delegationLink: summarizeExplain(q1[0]!['QUERY PLAN']),
          delegationHistory: summarizeExplain(q2[0]!['QUERY PLAN']),
          teamReturns: summarizeExplain(q3[0]!['QUERY PLAN']),
          sidebarLatestTask: summarizeExplain(qSidebar[0]!['QUERY PLAN']),
          delegationStatusBatch: summarizeExplain(
            q3StatusBatch[0]!['QUERY PLAN'],
          ),
          reserveClaim: summarizeExplain(q4[0]!['QUERY PLAN']),
          scheduleNativeMessage: summarizeExplain(q5[0]!['QUERY PLAN']),
          modelGatewayCalls: summarizeExplain(q6[0]!['QUERY PLAN']),
          businessRunOrigins: summarizeExplain(q7[0]!['QUERY PLAN']),
          businessRunOriginsVmOnly: summarizeExplain(
            q7HostTools[0]!['QUERY PLAN'],
          ),
          runEventsScheduled: summarizeExplain(q8[0]!['QUERY PLAN']),
        };
      };

      const after = await runQueries(db);

      // Measure baseline plans without 0279 indexes inside a rolled-back transaction.
      let before!: Awaited<ReturnType<typeof runQueries>>;
      const rollbackSentinel = Symbol('rollback-baseline');
      try {
        await db.begin(async (tx) => {
          for (const indexName of MIGRATION_0279_INDEXES)
            await tx.unsafe(`drop index ${indexName}`);
          // The comparison uses the schema before 0279, including the absence
          // of the later sidebar index that can also service native-ID probes.
          await tx`drop index allrice_d_entry_task_queue_sidebar_latest`;
          before = await runQueries(tx as unknown as typeof db);
          throw rollbackSentinel;
        });
      } catch (err) {
        if (err !== rollbackSentinel) throw err;
      }

      console.info(
        'PG-PR6 EXPLAIN (ANALYZE, BUFFERS) comparison (5,000+ rows):',
        JSON.stringify({ before, after }, null, 2),
      );

      // Every single core hot query must hit its 0279 index and avoid Seq Scan on its target table.
      expect(after.delegationLink.indexes).toContain(
        'allrice_d_entry_task_queue_delegation_lead',
      );
      expect(after.delegationLink.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );

      expect(after.delegationHistory.indexes).toContain(
        'allrice_d_entry_task_queue_delegation_lead',
      );
      expect(after.delegationHistory.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );
      expect(after.delegationHistory.sharedBlocks).toBeLessThan(
        before.delegationHistory.sharedBlocks,
      );

      expect(after.teamReturns.indexes).toContain(
        'allrice_d_entry_task_queue_delegation_run',
      );
      expect(after.teamReturns.indexes).toContain(
        'allrice_d_entry_task_queue_team_return_lead',
      );
      expect(after.teamReturns.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );
      expect(after.teamReturns.indexes).not.toContain(
        'allrice_d_entry_task_queue_sidebar_latest',
      );

      expect(after.sidebarLatestTask.indexes).toContain(
        'allrice_d_entry_task_queue_sidebar_latest',
      );
      expect(after.sidebarLatestTask.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );
      expect(after.sidebarLatestTask.sortNodes).toBe(0);

      // Batch status reads by id = any(...) must continue probing the primary key
      // rather than being hijacked onto allrice_d_entry_task_queue_delegation_run.
      expect(after.delegationStatusBatch.indexes).toContain(
        'allrice_d_entry_task_queue_pkey',
      );
      expect(after.delegationStatusBatch.indexes).not.toContain(
        'allrice_d_entry_task_queue_delegation_run',
      );
      expect(after.delegationStatusBatch.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );

      expect(after.reserveClaim.indexes).toContain(
        'allrice_d_entry_task_queue_queued_dispatch',
      );
      expect(after.reserveClaim.indexes).toContain(
        'allrice_d_entry_task_queue_session_queued',
      );
      expect(after.reserveClaim.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );
      expect(after.reserveClaim.sortNodes).toBe(0);

      expect(after.scheduleNativeMessage.indexes).toContain(
        'allrice_d_entry_task_queue_native_message',
      );
      expect(after.scheduleNativeMessage.seqScanTables).not.toContain(
        'allrice_d_entry_task_queue',
      );

      expect(after.modelGatewayCalls.indexes).toContain(
        'allrice_model_gateway_calls_run',
      );
      expect(after.modelGatewayCalls.seqScanTables).not.toContain(
        'allrice_model_gateway_calls',
      );

      expect(after.businessRunOrigins.indexes).toContain(
        'allrice_d_entry_business_run_origins_vm',
      );
      const originNode = after.businessRunOrigins.indexNodes.find(
        (n) => n.indexName === 'allrice_d_entry_business_run_origins_vm',
      );
      expect(originNode?.indexCond).toContain('vmId');
      expect(originNode?.indexCond).toContain('threadId');
      expect(originNode?.indexCond).toContain('rootNativeSessionId');
      expect(originNode?.filter ?? '').not.toContain('rootNativeSessionId');
      expect(after.businessRunOrigins.seqScanTables).not.toContain(
        'allrice_d_entry_business_run_origins',
      );

      expect(after.businessRunOriginsVmOnly.indexes).toContain(
        'allrice_d_entry_business_run_origins_vm',
      );
      expect(after.businessRunOriginsVmOnly.seqScanTables).not.toContain(
        'allrice_d_entry_business_run_origins',
      );

      expect(after.runEventsScheduled.indexes).toContain(
        'allrice_run_events_scheduled_message_ids',
      );
      expect(after.runEventsScheduled.seqScanTables).not.toContain(
        'allrice_run_events',
      );

      // Verify exact production assertModelScheduleReceipts lateral query also matches
      // the target scheduled event row cleanly.
      const [lateralMatch] = await db<{ id: string }[]>`
        select e.id
        from allrice_run_events e
        join allrice_runs r on r.id=e.run_id
        cross join lateral jsonb_array_elements(e.payload->'accountScheduleContributors') recorded(receipt)
        join jsonb_array_elements(${db.json([{ messageId: targetSchedMsgId }])}) wanted(receipt)
          on wanted.receipt->>'messageId'=recorded.receipt->>'messageId'
        where e.organization_id=${organizationId}
          and r.owner_id=${personId}
          and e.event_type='step.started'
          and e.payload->'scheduledMessageIds' ?| ${[targetSchedMsgId]}::text[]
          and (e.run_id<>${leadTaskId}
            or e.payload->>'accountScheduleTurn' is distinct from '1'
            or recorded.receipt<>wanted.receipt)
        limit 1`;
      expect(lateralMatch?.id).toBeTruthy();

      // Confirm baseline suffered sequential scans or extra sorts prior to 0279.
      expect(before.scheduleNativeMessage.seqScanTables).toContain(
        'allrice_d_entry_task_queue',
      );
      expect(before.modelGatewayCalls.seqScanTables).toContain(
        'allrice_model_gateway_calls',
      );
      expect(before.businessRunOrigins.seqScanTables).toContain(
        'allrice_d_entry_business_run_origins',
      );
      expect(before.runEventsScheduled.seqScanTables).toContain(
        'allrice_run_events',
      );
      expect(before.delegationHistory.sortNodes).toBeGreaterThan(0);
      expect(before.teamReturns.sortNodes).toBeGreaterThan(
        after.teamReturns.sortNodes,
      );
      expect(before.reserveClaim.sortNodes).toBeGreaterThan(0);

      // Exercise the actual five-second sweep with 25,000 ordinary prompts
      // and 1,000 completed Team runs that already have a delivery receipt.
      const seeded = await db<{ id: string; position: string }[]>`
        with history as (
          select gen_random_uuid() id, gs position, 'wake-history-' || gs request_id
          from generate_series(10001, 30000) gs
        ) insert into allrice_d_entry_task_queue (
          id,position,dispatch_position,person_id,organization_id,workspace_id,
          employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,
          login_session_id,input,state,native_message_id,native_cursor
        )
        select id,position,position,${personId},${organizationId},${workspaceId},
          ${leadEmp.instanceId},${leadEmp.threadId},${vmId},${leadEmp.nativeSessionId},
          'prompt',request_id,${loginSessionId},
          jsonb_build_object('builtInDelegation',jsonb_build_object(
            'kind','built-in','taskId',id,'requestId',request_id,
            'loginSessionId',${loginSessionId}::uuid,'binding',jsonb_build_object(
              'personId',${personId}::uuid,'organizationId',${organizationId}::uuid,
              'workspaceId',${workspaceId}::uuid,'employeeInstanceId',${leadEmp.instanceId}::uuid,
              'threadId',${leadEmp.threadId}::uuid,'vmId',${vmId}::uuid,
              'nativeSessionId',${leadEmp.nativeSessionId}::text,'parentNativeSessionId',null))),
          'succeeded','wake-message-' || position,position
        from history returning id,position`;
      await db`
        insert into allrice_d_entry_task_queue (
          id,position,dispatch_position,person_id,organization_id,workspace_id,
          employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,
          login_session_id,input,state,native_message_id,native_cursor
        )
        select gen_random_uuid(),lead.position+slots.n,lead.position+slots.n,
          lead.person_id,lead.organization_id,lead.workspace_id,
          case when slots.returned then lead.employee_instance_id else ${colleagueEmp.instanceId}::uuid end,
          case when slots.returned then lead.thread_id else ${colleagueEmp.threadId}::uuid end,
          lead.vm_id,case when slots.returned then lead.native_session_id else ${colleagueEmp.nativeSessionId} end,
          'delegation','wake-delivery-' || (lead.position+slots.n),lead.login_session_id,
          jsonb_build_object(
            'delegation',jsonb_build_object('runId',lead.id,'nativeSessionId',lead.native_session_id),
            'teamReturnAuthorization',jsonb_build_object('kind','built-in','grantEpoch',${grantEpoch}::uuid),
            'teamReturnToLead',slots.returned),
          'succeeded','wake-delivery-message-' || (lead.position+slots.n),lead.position+slots.n
        from allrice_d_entry_task_queue lead
        cross join (values (20000,false),(21000,true)) as slots(n,returned)
        where lead.person_id=${personId} and lead.position between 10001 and 11000`;
      await db`update person_virtual_machines set phase='stopped',egress_receipt=null,
        stopped_at=clock_timestamp() where person_id=${personId}`;
      await db`insert into allrice_d_entry_account_hosts (
        person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,stop_reason,stop_receipt,last_activity_at
      ) select person_id,organization_id,vm_id,instance_id,lease_epoch,${randomUUID()},'stopped','crash',${randomUUID()},clock_timestamp()
        from person_virtual_machines where person_id=${personId}`;
      await db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()+interval '1 day'
        where id=${queuedTaskId}`;
      await db`update allrice_d_entry_task_queue set input=input || '{"teamReturnDismissed":true}'
        where id=${leadTaskId}`;

      const statements: {
        connection: number;
        explain: () => PromiseLike<{ 'QUERY PLAN': unknown }[]>;
      }[] = [];
      const traced = database.createDedicatedDatabase(
        {
          options: {
            ...db.options,
            debug(connection, query, parameters) {
              if (!query.trimStart().startsWith('select vm.person_id')) return;
              statements.push({
                connection,
                explain: () =>
                  db.unsafe(
                    'explain (analyze, buffers, format json) ' + query,
                    parameters,
                  ),
              });
            },
          },
        },
        { max: 1, lockTimeoutMs: 500, statementTimeoutMs: 60_000 },
      );
      async function measureWake(label: string) {
        await db`analyze allrice_d_entry_task_queue, person_virtual_machines, allrice_d_entry_account_hosts`;
        const start = statements.length;
        const started = performance.now();
        const demand = await readDEntryBacklogWakeBatch(null, traced);
        const elapsedMs = performance.now() - started;
        const sample = statements.slice(start);
        expect(sample).toHaveLength(1);
        const [plan] = await sample[0]!.explain();
        const summary = summarizeExplain(plan!['QUERY PLAN']);
        console.info(
          'PG backlog wake EXPLAIN',
          JSON.stringify({
            label,
            ordinaryPrompts: 25000,
            previouslyReturned: 1000,
            sql: sample.length,
            connections: new Set(sample.map(({ connection }) => connection))
              .size,
            elapsedMs,
            summary,
            explain: plan!['QUERY PLAN'],
          }),
        );
        return { demand, summary };
      }

      try {
        const empty = await measureWake('zero demand');
        expect(empty.demand).toEqual([]);

        // Restore the legacy authorization and an active prompt. Two
        // members of the same built-in Run must yield only one wake.
        await db`update allrice_d_entry_task_queue set input=input-'teamReturnDismissed'
          where id=${leadTaskId}`;
        await db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()
          where id=${queuedTaskId}`;
        const pending = seeded.find(({ position }) => position === '15000')!.id;
        const failed = seeded.find(({ position }) => position === '15001')!.id;
        const failedWithoutRun = seeded.find(
          ({ position }) => position === '15002',
        )!.id;
        const wrongParent = seeded.find(
          ({ position }) => position === '15003',
        )!.id;
        await db`update allrice_d_entry_task_queue set state='failed' where id in (${failed},${failedWithoutRun})`;
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,visibility)
          values(${failed},${organizationId},${workspaceId},${personId},'failed','private')`;
        await db`
          insert into allrice_d_entry_task_queue (
            id,position,dispatch_position,person_id,organization_id,workspace_id,
            employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,
            login_session_id,input,state
          )
          select gen_random_uuid(),gs+32001,gs+32001,${personId},${organizationId},${workspaceId},
            ${colleagueEmp.instanceId},${colleagueEmp.threadId},${vmId},${colleagueEmp.nativeSessionId},
            'delegation','wake-pending-' || gs,${loginSessionId},
            jsonb_build_object('teamReturnAuthorization',jsonb_build_object('kind','built-in','grantEpoch',${grantEpoch}::uuid),
              'delegation',jsonb_build_object('runId',run_id,
                'nativeSessionId',case when run_id=${wrongParent}::uuid then 'foreign' else ${leadEmp.nativeSessionId} end)),
            'cancelled'
          from unnest(${[pending, pending, failed, failedWithoutRun, wrongParent]}::uuid[]) with ordinality as member(run_id,gs)`;
        const sparse = await measureWake('active, legacy and built-in demand');
        expect(sparse.demand.map(({ position }) => position)).toEqual([
          '5900',
          '5902',
          '15000',
          '15001',
        ]);
        const page = await readDEntryBacklogWakeBatch(
          { personId, position: '5902' },
          traced,
        );
        expect(page.map(({ position }) => position)).toEqual([
          '15000',
          '15001',
        ]);
        await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${loginSessionId}`;
        expect(await readDEntryBacklogWakeBatch(null, traced)).toEqual([]);
        expect(sparse.summary.indexes).toContain(
          'allrice_d_entry_task_queue_team_return_lead',
        );
        expect(sparse.summary.seqScanTables).not.toContain(
          'allrice_d_entry_task_queue',
        );
      } finally {
        await traced.end({ timeout: 5 });
      }

      // Every indexed query must execute well below 50ms on 5,000+ rows.
      for (const summary of Object.values(after)) {
        expect(summary.executionTimeMs).toBeLessThan(50);
      }

      // Silence unused variable warning for login.token while confirming session was created.
      expect(login.token.length).toBeGreaterThan(0);

      // PG-A05 sanity check: targetless ON CONFLICT DO NOTHING on allrice_messages
      // arbitrates both pkey/superkey and the partial client_message_id index without 23505.
      const dupClientMsgId = randomUUID();
      const msgId1 = randomUUID();
      const msgId2 = randomUUID();
      await db`
        insert into allrice_messages (
          id, organization_id, workspace_id, session_id, owner_id,
          role, content, visibility, client_message_id, status
        ) values (
          ${msgId1}, ${organizationId}, ${workspaceId}, ${leadEmp.threadId}, ${personId},
          'user', ${db.json({ text: 'first', citations: [] })}, 'private', ${dupClientMsgId}, 'completed'
        ) on conflict do nothing`;
      await db`
        insert into allrice_messages (
          id, organization_id, workspace_id, session_id, owner_id,
          role, content, visibility, client_message_id, status
        ) values (
          ${msgId2}, ${organizationId}, ${workspaceId}, ${leadEmp.threadId}, ${personId},
          'user', ${db.json({ text: 'second', citations: [] })}, 'private', ${dupClientMsgId}, 'completed'
        ) on conflict do nothing`;
      const [msgRow] = await db<{ id: string }[]>`
        select id from allrice_messages
        where session_id = ${leadEmp.threadId} and owner_id = ${personId}
          and client_message_id = ${dupClientMsgId}`;
      expect(msgRow?.id).toBe(msgId1);
    }, 60_000);
  },
);
