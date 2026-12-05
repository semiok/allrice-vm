import { UuidSchema, type RequestContext } from '@allrice/contracts';
import {
  DataAccessError,
  WorkbenchFileError,
  readWorkbenchFile,
  readWorkbenchFileForPortal,
} from '@allrice/database';
import { getRequestContext } from './identity/session';
import { sameOriginBrowserWrite } from './identity/request-origin';
import { referenceError, referenceHeaders } from './reference-library';
import { apiProblem } from './api-error-response';
import { portalAccountKind } from './portal/config';
import type { StorageErrorOptions } from './storage/responses';
export { referenceHeaders as workbenchFileHeaders };
export async function workbenchFileContext(request: Request, write = false) {
  if (write && !sameOriginBrowserWrite(request))
    throw new DataAccessError('authorization_denied');
  const login = await getRequestContext(request);
  if (!login) throw new DataAccessError('authentication_required');
  const expectedLogin = request.headers.get('x-allrice-expected-session-id');
  if (expectedLogin !== null && expectedLogin !== login.sessionId)
    throw new DataAccessError('authorization_denied');
  const workspaceId = UuidSchema.parse(
    new URL(request.url).searchParams.get('workspaceId') ?? login.workspaceId,
  );
  if (login.workspaceId && login.workspaceId !== workspaceId)
    throw new DataAccessError('authorization_denied');
  return { ...login, workspaceId };
}
export function workbenchFileError(
  error: unknown,
  options?: StorageErrorOptions,
) {
  if (error instanceof WorkbenchFileError && error.code === 'upload_expired')
    return apiProblem({
      status: 410,
      code: 'RESOURCE_NOT_FOUND',
      message: error.message,
    });
  if (error instanceof WorkbenchFileError)
    return apiProblem({
      status: error.code === 'invalid_file' ? 400 : 409,
      code: error.code === 'invalid_file' ? 'VALIDATION_FAILED' : 'CONFLICT',
      message: error.message,
    });
  return referenceError(error, options);
}

export function readWorkbenchFileForRequest(
  request: Request,
  context: RequestContext,
  objectId: string,
) {
  const kind = portalAccountKind(request.headers.get('host'));
  return kind
    ? readWorkbenchFileForPortal(context, objectId, kind)
    : readWorkbenchFile(context, objectId);
}
