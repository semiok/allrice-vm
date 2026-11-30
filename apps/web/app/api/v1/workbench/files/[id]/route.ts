import { UuidSchema } from '@allrice/contracts';
import { DataAccessError, readWorkbenchFileForPortal } from '@allrice/database';
import {
  workbenchFileContext,
  workbenchFileError,
  workbenchFileHeaders,
} from '../../../../../../lib/workbench-files';
export const runtime = 'nodejs';
export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const context = await workbenchFileContext(request);
    const { id } = await route.params;
    const { object, row } = await readWorkbenchFileForPortal(
      context,
      UuidSchema.parse(id),
      'employee',
    );
    if (
      object.organizationId !== context.organizationId ||
      object.workspaceId !== context.workspaceId ||
      object.ownerId !== context.actor.id
    )
      throw new DataAccessError('not_found');
    request.signal.throwIfAborted();
    return Response.json(
      {
        viewerId: context.actor.id,
        objectId: object.id,
        checksum: object.checksum,
        fileName: row.file_name,
      },
      { headers: workbenchFileHeaders },
    );
  } catch (error) {
    return workbenchFileError(error);
  }
}
export async function PATCH(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    await workbenchFileContext(request, true);
    UuidSchema.parse((await route.params).id);
    throw new DataAccessError('not_found');
  } catch (error) {
    return workbenchFileError(error);
  }
}
