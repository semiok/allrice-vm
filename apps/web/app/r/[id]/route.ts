import { decodeReferenceShortId } from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  getAuthorizedReferenceFile,
  locateReferencePublicationRevision,
  resolveWorkspaceId,
} from '@allrice/database';
import { bindRequestContext } from '../../../lib/identity/session';
import {
  referenceError,
  referenceHeaders,
} from '../../../lib/reference-library';
import { getStorageAdapter } from '../../../lib/storage/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function redirect(path: '/login' | '/chatflow', params: URLSearchParams) {
  return new Response(null, {
    status: 307,
    // Next may construct request.url from a private listener behind the proxy.
    headers: { ...referenceHeaders, Location: path + '?' + params.toString() },
  });
}

export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await route.params;
    const revisionId = decodeReferenceShortId(id);
    if (!revisionId) throw new DataAccessError('not_found');
    const authenticate = bindRequestContext(request);
    const signedIn = await authenticate();
    if (!signedIn)
      return redirect('/login', new URLSearchParams({ next: '/r/' + id }));
    const location = await locateReferencePublicationRevision(revisionId);
    if (!location) throw new DataAccessError('not_found');
    const context =
      signedIn.organizationId === location.organizationId
        ? signedIn
        : await authenticate({
            organizationId: location.organizationId,
            workspaceId: null,
          });
    if (!context) throw new DataAccessError('not_found');
    // Publications follow the organization audience. The viewer may be a
    // member of a different workspace than the publisher's original.
    const workspaceId = await resolveWorkspaceId(context);
    const file = await getAuthorizedReferenceFile(
      context,
      workspaceId,
      revisionId,
    );
    if (file.sourceId !== location.sourceId)
      throw new DataAccessError('not_found');
    if (new URL(request.url).searchParams.get('download') === '1') {
      const stream = await getStorageAdapter().get(file.object);
      try {
        const rechecked = await getAuthorizedReferenceFile(
          context,
          workspaceId,
          revisionId,
        );
        if (rechecked.sourceId !== location.sourceId)
          throw new DataAccessError('not_found');
      } catch (error) {
        await stream.cancel();
        throw error;
      }
      return new Response(stream, {
        headers: {
          ...referenceHeaders,
          'Content-Type': file.object.mediaType,
          'Content-Length': String(file.object.sizeBytes),
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName.replace(/[\r\n/\\]/g, '-'))}`,
        },
      });
    }
    return redirect(
      '/chatflow',
      new URLSearchParams({
        organizationId: location.organizationId,
        workspaceId,
        referenceSource: location.sourceId,
        referenceRevision: revisionId,
      }),
    );
  } catch (error) {
    const denied =
      (error instanceof IdentityError &&
        error.code === 'tenant_context_invalid') ||
      (error instanceof DataAccessError &&
        error.code === 'authorization_denied');
    const response = referenceError(
      denied ? new DataAccessError('not_found') : error,
    );
    for (const [name, value] of Object.entries(referenceHeaders))
      response.headers.set(name, value);
    return response;
  }
}
