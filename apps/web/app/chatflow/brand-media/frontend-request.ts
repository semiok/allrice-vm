import {
  ApiErrorSchema,
  ReferenceSelectionErrorSchema,
} from '@allrice/contracts';
import type { z } from 'zod';

export class BrandMediaRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: z.infer<typeof ApiErrorSchema>['error']['code'],
  ) {
    super(message);
  }
}

export function mayBeScopeDenial(
  cause: unknown,
): cause is BrandMediaRequestError {
  return (
    cause instanceof BrandMediaRequestError &&
    ((cause.status === 401 && cause.code === 'AUTHENTICATION_REQUIRED') ||
      (cause.status === 403 && cause.code === 'AUTHORIZATION_DENIED') ||
      (cause.status === 404 && cause.code === 'RESOURCE_NOT_FOUND') ||
      (cause.status === 409 &&
        (cause.code === 'EMPLOYEE_INSTANCE_ARCHIVED' ||
          cause.code === 'VERSION_CONFLICT')))
  );
}

export async function readBrandMediaResponse(
  response: Response,
): Promise<unknown> {
  const body = await response.json();
  if (!response.ok)
    throw new BrandMediaRequestError(
      body?.message ?? body?.error?.message ?? '暂时无法完成，请刷新后重试。',
      response.status,
      ApiErrorSchema.safeParse(body).data?.error.code ??
        ReferenceSelectionErrorSchema.safeParse(body).data?.error.code,
    );
  return body;
}
