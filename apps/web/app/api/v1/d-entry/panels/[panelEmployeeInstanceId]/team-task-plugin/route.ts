import { TeamTaskPluginChangeSchema } from '@allrice/contracts/team-task-plugin';
import { DataAccessError } from '@allrice/database';
import {
  changeTeamTaskPlugin,
  readTeamTaskPlugin,
  TeamTaskPluginConflict,
} from '@allrice/database/team-task-plugin';
import { apiProblem } from '../../../../../../../lib/api-error-response';
import { requireEmployeePanelsContext } from '../../../../../../../lib/d-entry/employee-panels-context';
import type { PanelRoute } from '../../../../../../../lib/d-entry/employee-panels-http';
import {
  workbenchFileError,
  workbenchFileHeaders,
} from '../../../../../../../lib/workbench-files';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function pluginResponse(
  request: Request,
  input: PanelRoute,
  write: boolean,
) {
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
    // Installation belongs to the account. The selected chat is still
    // checked by the panel boundary when one is supplied.
    const employee = { ...identity, threadId: null };
    const change = write
      ? TeamTaskPluginChangeSchema.safeParse(
          await request.json().catch(() => null),
        )
      : undefined;
    if (change && !change.success)
      return apiProblem({
        status: 400,
        code: 'VALIDATION_FAILED',
        message: '团队任务的安装请求无效。',
      });
    const result = change
      ? await changeTeamTaskPlugin(
          context,
          employee,
          change.data,
          request.signal,
        )
      : await readTeamTaskPlugin(context, employee);
    await scope.current();
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    if (error instanceof TeamTaskPluginConflict)
      return apiProblem({
        status: 409,
        code: 'CONFLICT',
        message: '团队任务状态已更新，请刷新后重试。',
      });
    return workbenchFileError(error);
  }
}

export function GET(request: Request, input: PanelRoute) {
  return pluginResponse(request, input, false);
}

export function POST(request: Request, input: PanelRoute) {
  return pluginResponse(request, input, true);
}
