import {
  TeamTaskPluginViewSchema,
  type TeamTaskPluginChange,
} from '@allrice/contracts/team-task-plugin';
import {
  vocationalSkillHeaders,
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

export async function requestTeamTaskPlugin(
  scope: VocationalSkillScope,
  signal: AbortSignal,
  change?: TeamTaskPluginChange,
) {
  const query = new URLSearchParams({ workspaceId: scope.workspaceId });
  const response = await fetch(
    `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/team-task-plugin?${query}`,
    {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: {
        ...vocationalSkillHeaders(scope),
        ...(change && { 'Content-Type': 'application/json' }),
      },
      signal,
      ...(change && { method: 'POST', body: JSON.stringify(change) }),
    },
  );
  if (!response.ok) throw new VocationalSkillRequestError(response.status);
  const data: unknown = await response.json();
  signal.throwIfAborted();
  return TeamTaskPluginViewSchema.parse(data);
}

type TeamTaskAccount = Pick<
  VocationalSkillScope,
  'organizationId' | 'personId'
>;

function changeEvent(scope: TeamTaskAccount) {
  return `allrice.team-task-plugin:${scope.organizationId}:${scope.personId}`;
}

// Notifications only invalidate local reads. The API and Worker still resolve
// authorization from the current account, employee and session.
export function notifyTeamTaskPluginChange(
  scope: VocationalSkillScope,
  change: TeamTaskPluginChange,
) {
  const topic = changeEvent(scope);
  const affected =
    change.operation === 'configure'
      ? {
          workspaceId: scope.workspaceId,
          employees: change.employeeChanges.map(({ employeeId }) => employeeId),
        }
      : null;
  window.dispatchEvent(new CustomEvent(topic, { detail: affected }));
  const channel = new BroadcastChannel(topic);
  try {
    channel.postMessage(affected);
  } finally {
    channel.close();
  }
}

export function watchTeamTaskPluginChanges(
  scope: VocationalSkillScope,
  invalidate: (affectsEmployee: boolean) => void,
  watchWorkspace = false,
) {
  const topic = changeEvent(scope);
  const channel = new BroadcastChannel(topic);
  function notify(affected: unknown) {
    if (
      affected &&
      typeof affected === 'object' &&
      'workspaceId' in affected &&
      typeof affected.workspaceId === 'string' &&
      'employees' in affected &&
      Array.isArray(affected.employees)
    ) {
      if (affected.workspaceId !== scope.workspaceId) return;
      const affectsEmployee = affected.employees.includes(
        scope.employeeInstanceId,
      );
      if (affectsEmployee || watchWorkspace) invalidate(affectsEmployee);
      return;
    }
    invalidate(true);
  }
  const onMessage = (event: MessageEvent) => notify(event.data);
  const onWindow = (event: Event) =>
    notify(event instanceof CustomEvent ? event.detail : null);
  channel.addEventListener('message', onMessage);
  window.addEventListener(topic, onWindow);
  return () => {
    window.removeEventListener(topic, onWindow);
    channel.close();
  };
}
