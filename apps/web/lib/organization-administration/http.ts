import { SingleCompanyLimitError } from '@allrice/database/single-company';
import { accountEntrySessionHeader } from '@allrice/contracts';
import {
  bindDEntryAdminHttpPublication,
  DataAccessError,
  IdentityError,
  EmployeeAccessBusyError,
  EmployeeInstanceError,
  OrganizationAdministrationError,
  OrganizationDepartmentError,
  listOrganizationDepartments,
  createOrganizationDepartment,
  updateOrganizationDepartment,
  listManagedOrganizations,
  getManagedOrganization,
  createManagedOrganization,
  updateManagedOrganization,
  listOrganizationPeople,
  importOrganizationPeople,
  updateOrganizationPerson,
  setOrganizationAccountStatus,
  resetOrganizationPassword,
} from '@allrice/database';
import { requirePlatformAdminContext } from '../identity/platform-admin';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { readAdminJson } from '../tenant-administration/http';
import { isRequestValidationError } from '../api-error-response';
import { extractPgConcurrencyError } from '../execution/responses';

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};
export async function organizationAdministrationHttp(
  request: Request,
  organizationId?: string,
  userId?: string,
  action?: 'people' | 'status' | 'password' | 'departments',
) {
  try {
    const context = await requirePlatformAdminContext(request);
    const peopleWrite =
      !!organizationId && !!userId && action !== 'departments';
    const peopleRead = request.method === 'GET' && action === 'people';
    const expected = request.headers.get('x-allrice-expected-session-id');
    if (
      (peopleWrite || (peopleRead && expected !== null)) &&
      (!context.sessionId || expected !== context.sessionId)
    )
      throw new DataAccessError('authentication_required');
    const url = new URL(request.url);
    if (request.method === 'GET') {
      if (peopleRead) bindDEntryAdminHttpPublication(context);
      const after = url.searchParams.get('after') ?? undefined;
      return Response.json(
        organizationId && action === 'departments'
          ? await listOrganizationDepartments(context, organizationId, after)
          : organizationId && action !== 'people'
            ? await getManagedOrganization(context, organizationId)
            : organizationId
              ? await listOrganizationPeople(context, organizationId, {
                  after,
                  search: url.searchParams.get('search') ?? undefined,
                })
              : await listManagedOrganizations(context, after),
        {
          headers: {
            ...headers,
            ...(action === 'people' &&
              context.sessionId && {
                [accountEntrySessionHeader]: context.sessionId,
              }),
          },
        },
      );
    }
    if (!sameOriginBrowserWrite(request))
      return Response.json({ code: 'ORIGIN_DENIED' }, { status: 403, headers });
    const input = await readAdminJson(
      request,
      action === 'people' ? 1_048_576 : 32_768,
    );
    const result =
      organizationId && action === 'departments'
        ? userId
          ? await updateOrganizationDepartment(
              context,
              organizationId,
              userId,
              input,
            )
          : await createOrganizationDepartment(context, organizationId, input)
        : !organizationId
          ? await createManagedOrganization(context, input)
          : !userId
            ? action === 'people'
              ? await importOrganizationPeople(context, organizationId, input)
              : await updateManagedOrganization(context, organizationId, input)
            : action === 'password'
              ? await resetOrganizationPassword(
                  context,
                  organizationId,
                  userId,
                  input,
                )
              : action === 'status'
                ? await setOrganizationAccountStatus(
                    context,
                    organizationId,
                    userId,
                    input,
                  )
                : await updateOrganizationPerson(
                    context,
                    organizationId,
                    userId,
                    input,
                  );
    if (peopleWrite) bindDEntryAdminHttpPublication(context, true);
    return Response.json(result, {
      headers: {
        ...headers,
        ...(peopleWrite &&
          context.sessionId && {
            [accountEntrySessionHeader]: context.sessionId,
          }),
      },
      status:
        !organizationId ||
        action === 'people' ||
        (action === 'departments' && !userId)
          ? 201
          : 200,
    });
  } catch (error) {
    let status = 503,
      code = 'ORGANIZATION_UNAVAILABLE';
    if (error instanceof DataAccessError) {
      status =
        error.code === 'authentication_required'
          ? 401
          : error.code === 'not_found'
            ? 404
            : 403;
      code =
        status === 401
          ? 'AUTHENTICATION_REQUIRED'
          : status === 404
            ? 'NOT_FOUND'
            : 'AUTHORIZATION_DENIED';
    } else if (error instanceof IdentityError) {
      status = 403;
      code = 'AUTHORIZATION_DENIED';
    } else if (error instanceof SingleCompanyLimitError) {
      return Response.json(
        { code: error.code, message: error.message },
        { status: 409, headers },
      );
    } else if (error instanceof EmployeeAccessBusyError) {
      status = 409;
      code = 'employee_access_busy';
    } else if (
      error instanceof EmployeeInstanceError &&
      error.code === 'employee_port_slots_full'
    ) {
      return Response.json(
        { code: error.code, message: error.message },
        { status: 409, headers },
      );
    } else if (
      error instanceof OrganizationAdministrationError ||
      error instanceof OrganizationDepartmentError
    ) {
      status = 409;
      code = error.code;
    } else if (
      error instanceof SyntaxError ||
      isRequestValidationError(error)
    ) {
      status = 400;
      code = 'INVALID_REQUEST';
    } else if (extractPgConcurrencyError(error)?.code === '23505') {
      status = 409;
      code = 'organization_conflict';
    }
    return Response.json({ code }, { status, headers });
  }
}
