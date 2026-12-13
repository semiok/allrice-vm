import { PersonalSceneFileHistoryQuerySchema } from '@allrice/contracts';
import {
  DataAccessError,
  listPersonalSceneFileHistory,
} from '@allrice/database';
import { getRequestContext } from '../../../../../../../lib/identity/session';
import { employeeHubErrorResponse } from '../../../../../../../lib/employeehub/responses';

export const runtime = 'nodejs';
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const query = PersonalSceneFileHistoryQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(
      await listPersonalSceneFileHistory(
        { ...context, workspaceId: query.workspaceId ?? context.workspaceId },
        (await params).id,
        query.beforeRevision,
      ),
      { headers },
    );
  } catch (error) {
    const response = employeeHubErrorResponse(error);
    Object.entries(headers).forEach(([key, value]) =>
      response.headers.set(key, value),
    );
    return response;
  }
}
