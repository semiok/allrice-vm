import { sameOriginBrowserWrite } from '../../../../../../lib/identity/request-origin';
import {
  AddEmployeeModuleInputSchema,
  UuidSchema,
  brandMediaPluginPublished,
} from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeModuleError,
  addEmployeeInstanceModule,
  assertEmployeeInstanceModuleReadAccess,
  listEmployeeInstanceModules,
  listVocationalBrandMediaBindings,
  readApplicationBuiltinModules,
} from '@allrice/database';
import { requireRequestContext } from '../../../../../../lib/identity/session';
import { brandMediaErrorResponse } from '../../../../../../lib/brand-media/responses';
import { brandMediaPortalDeadline } from '../../../../../../lib/d-entry/brand-media-portal';
import {
  EmployeePanelAccessLost,
  qualifyEmployeePanel,
  withEmployeePanelAccessLoss,
} from '../../../../../../lib/d-entry/employee-panels-context';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };
type Route = { params: Promise<{ id: string }> };
export async function GET(request: Request, { params }: Route) {
  try {
    const context = await requireRequestContext(request);
    const login = request.headers.get('x-allrice-expected-session-id');
    const viewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      (login !== null && login !== context.sessionId) ||
      (viewer !== null && viewer !== context.actor.id)
    )
      throw new EmployeePanelAccessLost('login');
    const query = new URL(request.url).searchParams;
    const workspaceId = query.get('workspaceId') ?? context.workspaceId;
    if (
      !workspaceId ||
      (context.workspaceId && context.workspaceId !== workspaceId)
    )
      throw new EmployeePanelAccessLost('workspace');
    const selectedContext = { ...context, workspaceId };
    const scope = {
      workspaceId,
      instanceId: UuidSchema.parse((await params).id).toLowerCase(),
    };
    request.signal.throwIfAborted();
    if (query.get('view') === 'vocational') {
      if (viewer === null) throw new EmployeePanelAccessLost('login');
      const selected = UuidSchema.array()
        .parse(query.getAll('employeeId'))
        .map((id) => id.toLowerCase());
      if (!selected.includes(scope.instanceId))
        throw new DataAccessError('authorization_denied');
      const bindings = await qualifyEmployeePanel(
        () =>
          brandMediaPluginPublished
            ? listVocationalBrandMediaBindings(selectedContext, selected)
            : assertEmployeeInstanceModuleReadAccess(
                selectedContext,
                scope,
              ).then(() => []),
        selectedContext,
      );
      brandMediaPortalDeadline(request, selectedContext, workspaceId);
      request.signal.throwIfAborted();
      return Response.json({ bindings }, { headers });
    }
    // App builtins are separate from the existing brand module bindings.
    await qualifyEmployeePanel(
      () => assertEmployeeInstanceModuleReadAccess(selectedContext, scope),
      selectedContext,
    );
    request.signal.throwIfAborted();
    const applicationModules = await readApplicationBuiltinModules('web');
    request.signal.throwIfAborted();
    const current = await qualifyEmployeePanel(
      () =>
        brandMediaPluginPublished
          ? listEmployeeInstanceModules(selectedContext, scope)
          : assertEmployeeInstanceModuleReadAccess(selectedContext, scope).then(
              () => ({ modules: [] }),
            ),
      selectedContext,
    );
    request.signal.throwIfAborted();
    return Response.json({ ...current, applicationModules }, { headers });
  } catch (error) {
    return withEmployeePanelAccessLoss(brandMediaErrorResponse(error), error);
  }
}
export async function POST(request: Request, { params }: Route) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await requireRequestContext(request);
    const input = AddEmployeeModuleInputSchema.parse(await request.json());
    if (input.instanceId !== UuidSchema.parse((await params).id).toLowerCase())
      throw new DataAccessError('authorization_denied');
    if (!brandMediaPluginPublished)
      throw new EmployeeModuleError('module_unavailable');
    return Response.json(await addEmployeeInstanceModule(context, input), {
      headers,
    });
  } catch (error) {
    return brandMediaErrorResponse(error);
  }
}
