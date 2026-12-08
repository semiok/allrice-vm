import {
  EmployeeApplicationPluginChangeSchema,
  subagentPlugin,
  type EmployeeApplicationPluginView,
} from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { DataAccessError, dEntryAuthorityChannel } from '@allrice/database';
import {
  changeSubagentPlugin,
  readSubagentPlugin,
  SubagentPluginConflict,
} from '@allrice/database/subagent-plugin';
import {
  changeTeamTaskPlugin,
  readTeamTaskPlugin,
  TeamTaskPluginConflict,
} from '@allrice/database/team-task-plugin';
import { apiProblem } from '../api-error-response';
import { workbenchFileError, workbenchFileHeaders } from '../workbench-files';
import {
  employeePanelsDependencies,
  requireEmployeePanelsContext,
  withEmployeePanelAccessLoss,
  withEmployeePanelWriteCheck,
} from './employee-panels-context';
import type { PanelRoute } from './employee-panels-http';

export async function employeeApplicationPluginResponse(
  request: Request,
  input: PanelRoute,
  plugin: 'subagent' | 'team-task',
  write: boolean,
) {
  const subagent = plugin === 'subagent';
  const name = subagent ? subagentPlugin.name : teamTaskPlugin.name;
  try {
    const { panelEmployeeInstanceId } = await input.params;
    if (!request.headers.get('x-allrice-expected-viewer-id'))
      throw new DataAccessError('authorization_denied');
    const scope = await requireEmployeePanelsContext(
      request,
      panelEmployeeInstanceId,
      write,
      employeePanelsDependencies,
      { recheck: 'caller' },
    );
    const { context, identity } = scope;
    // Installation is account-scoped. A supplied thread has already been
    // checked at the panel boundary.
    const employee = { ...identity, threadId: null };
    let result: EmployeeApplicationPluginView;
    if (write) {
      const change = EmployeeApplicationPluginChangeSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!change.success)
        return apiProblem({
          status: 400,
          code: 'VALIDATION_FAILED',
          message: name + '的安装请求无效。',
        });
      const { context: current } = await scope.current();
      const db = withEmployeePanelWriteCheck(async (tx) => {
        if (subagent)
          await tx`select pg_notify(${dEntryAuthorityChannel}, jsonb_build_object(
            'schema',current_schema(),'table','allrice_subagent_plugin','id',null,
            'organizationId',${identity.organizationId}::text,'workspaceId',null,
            'personId',${identity.personId}::text)::text)`;
        await scope.assertWriteCurrent(tx);
      });
      result = subagent
        ? await changeSubagentPlugin(
            current,
            employee,
            change.data,
            request.signal,
            db,
          )
        : await changeTeamTaskPlugin(
            current,
            employee,
            change.data,
            request.signal,
            db,
          );
    } else {
      result = subagent
        ? await readSubagentPlugin(context, employee)
        : await readTeamTaskPlugin(context, employee);
    }
    await scope.current();
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    const Conflict = subagent ? SubagentPluginConflict : TeamTaskPluginConflict;
    if (error instanceof Conflict)
      return apiProblem({
        status: 409,
        code: 'CONFLICT',
        message: name + '状态已更新，请刷新后重试。',
      });
    return withEmployeePanelAccessLoss(workbenchFileError(error), error);
  }
}
