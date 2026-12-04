import {
  EmployeeApplicationPluginViewSchema,
  type EmployeeApplicationPluginChange,
} from '@allrice/contracts/employee-application-plugin';
import {
  vocationalSkillHeaders,
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

function applicationPluginClient(
  route: 'team-task-plugin' | 'subagent-plugin',
) {
  async function request(
    scope: VocationalSkillScope,
    signal: AbortSignal,
    change?: EmployeeApplicationPluginChange,
  ) {
    const query = new URLSearchParams({ workspaceId: scope.workspaceId });
    const response = await fetch(
      `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/${route}?${query}`,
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
    return EmployeeApplicationPluginViewSchema.parse(data);
  }

  type PluginAccount = Pick<
    VocationalSkillScope,
    'organizationId' | 'personId'
  >;

  function changeEvent(scope: PluginAccount) {
    return `allrice.${route}:${scope.organizationId}:${scope.personId}`;
  }

  // Notifications only invalidate local reads. The API and Worker still resolve
  // authorization from the current account, employee and session.
  function notify(
    scope: VocationalSkillScope,
    change: EmployeeApplicationPluginChange,
  ) {
    const topic = changeEvent(scope);
    const affected =
      change.operation === 'configure'
        ? {
            workspaceId: scope.workspaceId,
            employees: change.employeeChanges.map(
              ({ employeeId }) => employeeId,
            ),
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

  function watch(
    scope: VocationalSkillScope,
    invalidate: (
      affectsEmployee: boolean,
      employees?: readonly string[],
    ) => void,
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
        Array.isArray(affected.employees) &&
        affected.employees.every((id) => typeof id === 'string')
      ) {
        if (affected.workspaceId !== scope.workspaceId) return;
        const affectsEmployee = affected.employees.includes(
          scope.employeeInstanceId,
        );
        if (affectsEmployee || watchWorkspace)
          invalidate(affectsEmployee, affected.employees);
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

  return { request, notify, watch };
}

export const teamTaskPluginClient = applicationPluginClient('team-task-plugin');
export const subagentPluginClient = applicationPluginClient('subagent-plugin');
export const {
  request: requestTeamTaskPlugin,
  notify: notifyTeamTaskPluginChange,
  watch: watchTeamTaskPluginChanges,
} = teamTaskPluginClient;
