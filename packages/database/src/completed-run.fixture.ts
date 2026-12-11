import { createEmployeeAdministrationFixture } from './employee-administration.fixture.ts';
import { assignPublishedPlatformEmployeeToWorkspace } from './employees/platform-employees.ts';
/** Synthetic completed Run; callers must provide their dedicated schema. */
import { authorizeFixturePlatformAdministrator } from './platform-authority.fixture.ts';
import { createHash, randomUUID } from 'node:crypto';
import { ensureGeneralEmployeeInstance } from './employees/employee-instances.ts';
import { withLegacy3xRolloutPolicy } from './d-entry-release-policy.fixture.ts';
import type postgres from 'postgres';
import type { RequestContext, Role } from '@allrice/contracts';
import {
  ensureDefaultEmployee,
  getChatSessionHistory,
} from './workspace/service.ts';

export async function createCompletedRunFixture(
  db: ReturnType<typeof postgres>,
  options: {
    published?: boolean;
    authenticated?: boolean;
    promptSnapshot?: postgres.JSONValue;
  } = {},
) {
  const org = randomUUID(),
    workspace = randomUUID(),
    user = randomUUID();
  await db`insert into allrice_organizations(id,slug,name) values(${org},${`p20-${org}`},'P20 synthetic')`;
  await db`insert into allrice_workspaces(id,organization_id,slug,name) values(${workspace},${org},'p20','P20 synthetic')`;
  async function member(role: Role, id = randomUUID()) {
    const membership = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash) values(${id},${`${id}@example.test`},'P20 synthetic','not-a-password')`;
    await db`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role) values(${membership},${org},${workspace},${id},${role})`;
    const context: RequestContext = {
      requestId: randomUUID(),
      sessionId: randomUUID(),
      actor: { type: 'user', id },
      organizationId: org,
      workspaceId: workspace,
      authenticatedAt: new Date().toISOString(),
      memberships: [
        {
          id: membership,
          userId: id,
          organizationId: org,
          workspaceId: workspace,
          role,
          active: true,
        },
      ],
    };
    if (options.authenticated)
      await db`insert into allrice_sessions(id,user_id,token_hash,expires_at) values(${context.sessionId},${id},${createHash('sha256').update(randomUUID()).digest('hex')},now()+interval '1 hour')`;
    return context;
  }
  const owner = await member('member', user),
    reviewer = await member('member'),
    neighbor = await member('member');
  await authorizeFixturePlatformAdministrator(db, reviewer.actor.id);
  const defaultAssignment = await withLegacy3xRolloutPolicy(db, () =>
    ensureDefaultEmployee(owner, workspace),
  );
  if (defaultAssignment)
    await ensureGeneralEmployeeInstance(db, defaultAssignment.id);
  let publishedVersion: string | null = null;
  if (options.published) {
    const source = await createEmployeeAdministrationFixture(db);
    await source.preview();
    await source.publish();
    await assignPublishedPlatformEmployeeToWorkspace(
      source.definition.key,
      workspace,
    );
    const [v] =
      await db`select employee_version_id from allrice_employee_version_sources
      where workspace_id=${workspace} and platform_employee_id=${source.employeeId}`;
    publishedVersion = v!.employee_version_id;
  }
  const [assignment] = await db<{ id: string; employee_version_id: string }[]>`
    select id,employee_version_id from allrice_employee_assignments where user_id=${user} and workspace_id=${workspace}
      and (${publishedVersion}::uuid is null or employee_version_id=${publishedVersion}) order by created_at desc limit 1`;
  // This fixture represents an already completed historical task, not a new
  // admission. Keep its original unbound history instead of manufacturing a
  // current executor approval or a per-Run binding for the synthetic result.
  const sessionId = randomUUID();
  await db`insert into allrice_chat_sessions
    (id,organization_id,workspace_id,owner_id,title,employee_assignment_id,employee_version_id)
    values(${sessionId},${org},${workspace},${user},'P20 completed task',${assignment!.id},${assignment!.employee_version_id})`;
  const { session } = await getChatSessionHistory(owner, workspace, sessionId);
  const run = randomUUID(),
    message = randomUUID(),
    assistant = randomUUID();
  const text =
    'Reconciliation rule: preserve original files and use decimal amounts. Private customer: SYNTHETIC-ONLY.';
  await db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content,status)
    values(${message},${org},${workspace},${session.id},${user},'user',${db.json({ text, citations: [] })},'completed'),
    (${assistant},${org},${workspace},${session.id},${user},'assistant','{"text":"Synthetic task delivered","citations":[]}','completed')`;
  await db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input) values(${run},${org},${workspace},${user},'succeeded','{}','{}')`;
  await db`insert into allrice_employee_runs(run_id,organization_id,workspace_id,owner_id,employee_assignment_id,employee_version_id,session_id,user_message_id,assistant_message_id,status,completed_at,provider_snapshot,prompt_snapshot)
    values(${run},${org},${workspace},${user},${assignment!.id},${assignment!.employee_version_id},${session.id},${message},${assistant},'succeeded',now(),'{}',${db.json(options.promptSnapshot ?? {})})`;
  const input = {
    clientRequestId: randomUUID(),
    runId: run,
    messageId: message,
    sourceExcerpt: 'preserve original files and use decimal amounts',
    content:
      'Reconciliation rule: preserve original files and use decimal amounts.',
    memoryClass: 'work_note',
    scope: 'private',
    shareAcknowledged: false,
  };
  return {
    org,
    workspace,
    user,
    owner,
    reviewer,
    neighbor,
    session,
    run,
    message,
    assistant,
    input,
    member,
  };
}
