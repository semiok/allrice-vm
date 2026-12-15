import { DataAccessError } from '@allrice/database';
import {
  EmployeeMemoryListQuerySchema,
  EmployeeMemoryMutationInputSchema,
  MemoryDetailQueryProjectionSchema,
} from '@allrice/contracts';
import { getRequestContext } from '../../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { storageErrorResponse } from '../../../../../lib/storage/responses';
import { personalEmployeeMemory } from '../../../../../lib/memory/employee-memory-personal-source';

export const runtime = 'nodejs';

export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const expected = request.headers.get('x-allrice-expected-session-id');
    const viewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      (expected && expected !== context.sessionId) ||
      (viewer && viewer !== context.actor.id)
    )
      throw new DataAccessError('authentication_required');
    const query = EmployeeMemoryListQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const result = await personalEmployeeMemory.detail(
      context,
      MemoryDetailQueryProjectionSchema.parse({
        ...query,
        memoryId: (await route.params).id,
      }),
      request.signal,
    );
    return Response.json(result, {
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    const response = storageErrorResponse(error);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}

export async function PATCH(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const expected = request.headers.get('x-allrice-expected-session-id');
    const viewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      (expected && expected !== context.sessionId) ||
      (viewer && viewer !== context.actor.id)
    )
      throw new DataAccessError('authentication_required');
    const workspaceId = new URL(request.url).searchParams.get('workspaceId');
    if (!workspaceId) throw new DataAccessError('not_found');
    const { id } = await route.params;
    const input = await request.json();
    const result = await personalEmployeeMemory.correct(
      context,
      { target: { workspaceId, memoryId: id }, body: input },
      request.signal,
    );
    return Response.json(result, {
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    const response = storageErrorResponse(error);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}

export async function DELETE(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const expected = request.headers.get('x-allrice-expected-session-id');
    const viewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      (expected && expected !== context.sessionId) ||
      (viewer && viewer !== context.actor.id)
    )
      throw new DataAccessError('authentication_required');
    const workspaceId = new URL(request.url).searchParams.get('workspaceId');
    if (!workspaceId) throw new DataAccessError('not_found');
    const { id } = await route.params;
    const body = EmployeeMemoryMutationInputSchema.parse(await request.json());
    await personalEmployeeMemory.withdraw(
      context,
      { target: { workspaceId, memoryId: id }, body },
      request.signal,
    );
    const headers = { 'cache-control': 'private, no-store', vary: 'Accept' };
    if (request.headers.get('accept') === 'application/json')
      return Response.json(
        { status: 'recorded', operationKey: body.idempotencyKey },
        { headers },
      );
    return new Response(null, { status: 204, headers });
  } catch (error) {
    const response = storageErrorResponse(error);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}
