import {
  sidebarBrowserEnabled,
  sidebarBrowserView,
  type DEntryIdentity,
  type SidebarBrowserBinding,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { browserControlEnabled } from './browser-control-authority.ts';

type Row = {
  id: string;
  grant_id: string;
  target_id: string;
  control_fence: number;
  state: string;
  task_status: string;
  address: string | null;
  occupying_employee: string | null;
};

/** The request boundary must supply a current server-resolved DSH identity.
 * An old login, sibling thread, subagent, or stale native owner grants no view. */
export async function readDEntrySidebarBrowser(
  identity: DEntryIdentity,
  loginSessionId: string,
  target?: Pick<SidebarBrowserBinding, 'id' | 'fence'>,
  db = getDatabase(),
) {
  if (
    !sidebarBrowserEnabled() ||
    !browserControlEnabled() ||
    !identity.threadId
  )
    return null;
  const [row] = await db<Row[]>`
    select w.id,w.grant_id,t.target_id,w.control_fence,w.state,t.status task_status,
      case when w.state='agent' then w.observation->>'url' end address,
      case when t.status='queued' then (
        select left(coalesce(employee.profile->>'name',version.name),200)
        from allrice_browser_workspaces peer
        join allrice_managed_browser_tasks busy on busy.id=peer.task_id and busy.status='running'
        join allrice_chat_sessions thread on thread.id=peer.session_id
        join allrice_employee_instances employee on employee.id=thread.employee_instance_id
          and employee.owner_id=w.owner_id and employee.organization_id=w.organization_id and employee.workspace_id=w.workspace_id
        join allrice_employee_versions version on version.id=employee.creation_version_id
        where peer.owner_id=w.owner_id and peer.organization_id=w.organization_id
          and peer.workspace_id=w.workspace_id and peer.id<>w.id and peer.stopped_at is null
        order by busy.started_at,busy.id limit 1
      ) end occupying_employee
    from allrice_browser_workspaces w
    join allrice_managed_browser_tasks t on t.id=w.task_id and t.a5_call_id=w.a5_call_id
    join allrice_run_events e on e.id=w.a5_call_id and e.run_id=w.run_id
    join allrice_browser_control_grants g on g.id=w.grant_id and g.version=w.grant_version
      and g.enabled and g.revoked_at is null and g.transport='cloud'
    where w.organization_id=${identity.organizationId} and w.workspace_id=${identity.workspaceId}
      and w.owner_id=${identity.personId} and w.session_id=${identity.threadId}
      and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
      and e.payload->>'loginSessionId'=${loginSessionId}
      and e.payload#>>'{session,employeeInstanceId}'=${identity.employeeInstanceId}
      and e.payload#>>'{session,preset,employeeRevision}'=${String(identity.employeeRevision)}
      and e.payload#>>'{session,preset,employeeVersionId}'=${identity.employeeVersionId}
      and e.payload#>>'{session,parentNativeSessionId}' is null
      and (${target?.id ?? null}::uuid is null or (w.id=${target?.id ?? null} and w.control_fence=${target?.fence ?? null}
        and w.expires_at>clock_timestamp() and t.status='running' and w.state in ('agent','human','paused')))
    order by (t.status='running' and w.state not in ('closed','unknown')) desc,
      (w.state not in ('closed','unknown')) desc,w.created_at desc,w.id desc limit 1`;
  if (!row) return null;
  const mode =
    row.task_status === 'queued' && row.state === 'starting'
      ? 'queued'
      : row.state === 'paused'
        ? 'login'
        : row.state === 'takeover_pending'
          ? 'taking_over'
          : row.state === 'resume_pending'
            ? 'resuming'
            : row.state === 'close_pending'
              ? 'closing'
              : row.state === 'unknown'
                ? 'unconfirmed'
                : row.state;
  return {
    view: sidebarBrowserView.parse({
      id: row.id,
      fence: row.control_fence,
      mode,
      address: row.address,
      occupyingEmployee: row.occupying_employee,
    }),
    watch: {
      browserId: row.id,
      grantId: row.grant_id,
      targetId: row.target_id,
    },
  };
}
