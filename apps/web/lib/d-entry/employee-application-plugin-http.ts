import {
  EmployeeApplicationPluginChangeSchema,
  subagentPlugin,
  type EmployeeApplicationPluginView,
} from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { DataAccessError } from '@allrice/database';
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
import { requireEmployeePanelsContext } from './employee-panels-context';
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
    );
    const { context, identity } = await scope.current();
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
      const changePlugin = subagent
        ? changeSubagentPlugin
        : changeTeamTaskPlugin;
      result = await changePlugin(
        context,
        employee,
        change.data,
        request.signal,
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
    return workbenchFileError(error);
  }
}
