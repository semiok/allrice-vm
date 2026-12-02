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
export function notifyTeamTaskPluginChange(scope: TeamTaskAccount) {
  const topic = changeEvent(scope);
  window.dispatchEvent(new Event(topic));
  const channel = new BroadcastChannel(topic);
  try {
    channel.postMessage(null);
  } finally {
    channel.close();
  }
}

export function watchTeamTaskPluginChanges(
  scope: TeamTaskAccount,
  invalidate: () => void,
) {
  const topic = changeEvent(scope);
  const channel = new BroadcastChannel(topic);
  channel.addEventListener('message', invalidate);
  window.addEventListener(topic, invalidate);
  return () => {
    window.removeEventListener(topic, invalidate);
    channel.close();
  };
}
