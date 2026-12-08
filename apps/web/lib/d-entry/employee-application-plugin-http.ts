import {
  EmployeeApplicationPluginChangeSchema,
  subagentPlugin,
  type EmployeeApplicationPluginView,
} from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import {
  DataAccessError,
  dEntryAuthorityChannel,
  getDatabase,
} from '@allrice/database';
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
} from './employee-panels-context';
import type { PanelRoute } from './employee-panels-http';

function pluginWriteDatabase(
  assertPortalCredential: () => void,
  notify?: { organizationId: string; personId: string },
) {
  const db = getDatabase();
  type Transaction = Parameters<Parameters<typeof db.begin>[1]>[0];
  // The domain writer still owns its transaction and authorization. The
  // signed Cookie check adds no reads. A Subagent hint commits with its write.
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'begin') return Reflect.get(target, property, receiver);
      return (
        change: (tx: Transaction) => Promise<EmployeeApplicationPluginView>,
      ) =>
        db.begin(async (tx) => {
          assertPortalCredential();
          const result = await change(tx);
          if (notify)
            await tx`select pg_notify(${dEntryAuthorityChannel}, jsonb_build_object(
              'schema',current_schema(),'table','allrice_subagent_plugin','id',null,
              'organizationId',${notify.organizationId}::text,'workspaceId',null,
              'personId',${notify.personId}::text)::text)`;
          assertPortalCredential();
          return result;
        });
    },
  });
}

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
      const { context: current, identity: receipt } = await scope.current();
      const db = pluginWriteDatabase(
        scope.assertPortalCredential,
        subagent ? receipt : undefined,
      );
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
