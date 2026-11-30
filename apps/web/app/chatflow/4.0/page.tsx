import { DEntrySelectionInputSchema, UuidSchema } from '@allrice/contracts';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { IdentityError, preparePersonNativeWebRoster } from '@allrice/database';
import {
  findDEntryCreationWorkspace,
  findDEntryEmployee,
} from '../../../lib/d-entry/entry-threads';
import { getRequestContext } from '../../../lib/identity/session';
import { EmployeeFirstStart } from './employee-first-start';
import { EmployeeAccountUnavailable } from './employee-entry-status';
import { EmployeeAccountOpening } from './employee-entry-transition';

export const dynamic = 'force-dynamic';

export default async function EmployeeNativeEntryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    // Preserve duplicates and unknown keys for the strict entry parser.
    for (const item of Array.isArray(value)
      ? value
      : value === undefined
        ? []
        : [value])
      query.append(key, item);
  }
  const openError = query.get('openError');
  if (openError === 'denied' || openError === 'failed') {
    query.delete('openError');
    const retryTo =
      query.size === [...new Set(query.keys())].length &&
      DEntrySelectionInputSchema.safeParse(Object.fromEntries(query)).success
        ? '/chatflow/4.0?' + query.toString()
        : '/chatflow/4.0';
    return <EmployeeAccountUnavailable status={openError} retryTo={retryTo} />;
  }
  const requestedWorkspace =
    query.size === 1 && query.has('workspaceId')
      ? UuidSchema.safeParse(query.get('workspaceId'))
      : undefined;
  if (!query.size || requestedWorkspace?.success) {
    const auth = await getRequestContext(
      new Request('http://localhost/chatflow/4.0', {
        headers: await headers(),
      }),
    ).then(
      (context) => ({ context, state: 'checked' as const }),
      (error: unknown) => ({
        context: null,
        state:
          error instanceof IdentityError &&
          ['tenant_context_invalid', 'authorization_denied'].includes(
            error.code,
          )
            ? ('denied' as const)
            : ('unavailable' as const),
      }),
    );
    if (auth.state !== 'checked')
      return (
        <EmployeeAccountUnavailable
          status={auth.state === 'unavailable' ? 'failed' : 'denied'}
        />
      );
    if (!auth.context) redirect('/login?next=%2Fchatflow%2F4.0');
    const context = requestedWorkspace?.success
      ? { ...auth.context, workspaceId: requestedWorkspace.data }
      : auth.context;
    if (
      auth.context.workspaceId &&
      auth.context.workspaceId !== context.workspaceId
    )
      return <EmployeeAccountUnavailable status="denied" />;
    try {
      let selection = await findDEntryEmployee(context);
      if (!selection && context.actor.type === 'user') {
        const workspaceId = await findDEntryCreationWorkspace(context);
        if (workspaceId) {
          // Existing assignments can precede their general instances.
          const { entries } = await preparePersonNativeWebRoster(context);
          if (
            !entries.some(
              (entry) =>
                !context.workspaceId ||
                entry.workspaceId === context.workspaceId,
            )
          )
            return (
              <EmployeeFirstStart
                organizationId={context.organizationId}
                workspaceId={workspaceId}
                viewerId={context.actor.id}
              />
            );
          selection = await findDEntryEmployee(context);
        }
      }
      if (!selection)
        return <EmployeeAccountUnavailable status="selection-unavailable" />;
      query.delete('workspaceId');
      for (const [key, value] of Object.entries(selection))
        query.set(key, value);
    } catch {
      return <EmployeeAccountUnavailable status="failed" />;
    }
  }
  if (
    [...query.keys()].some((key) => query.getAll(key).length !== 1) ||
    !DEntrySelectionInputSchema.safeParse(Object.fromEntries(query)).success
  )
    return <EmployeeAccountUnavailable status="selection-unavailable" />;
  return <EmployeeAccountOpening href={'/chatflow/4.0/account?' + query} />;
}
