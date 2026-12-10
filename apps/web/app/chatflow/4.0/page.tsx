import { DEntrySelectionInputSchema, UuidSchema } from '@allrice/contracts';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  DataAccessError,
  EmployeeInstanceError,
  IdentityError,
  findExistingDEntryAccountThread,
  isDEntryFirstEmployee,
  prepareDEntryEntryAssignments,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import {
  findDEntryCreationWorkspace,
  findDEntryEmployee,
} from '../../../lib/d-entry/entry-threads';
import { readStartupProfileAssetUrls } from '../../../lib/d-entry/released-profile-assets';
import {
  accountSelectionCookie,
  readAccountSelection,
} from '../../../lib/d-entry/account-selection';
import { primeAccountEntry } from '../../../lib/d-entry/account-workbench-http';
import {
  extractPgConcurrencyError,
  retryPgConcurrency,
} from '../../../lib/execution/responses';
import { getRequestContext } from '../../../lib/identity/session';
import { EmployeeFirstStart } from './employee-first-start';
import { EmployeeAccountUnavailable } from './employee-entry-status';
import {
  EmployeeAccountFirstConversation,
  EmployeeAccountInitialSetup,
  EmployeeAccountOpening,
} from './employee-entry-transition';

export const dynamic = 'force-dynamic';

async function restoreSelection(
  context: NonNullable<Awaited<ReturnType<typeof getRequestContext>>>,
) {
  if (context.actor.type !== 'user') return null;
  const key = accountSelectionCookie(context.organizationId, context.actor.id);
  const saved = readAccountSelection((await cookies()).get(key)?.value);
  if (
    !saved ||
    (context.workspaceId && context.workspaceId !== saved.workspaceId)
  )
    return null;
  try {
    await requireDEntryNativeIdentity(context, saved);
    return saved;
  } catch (error) {
    if (
      (error instanceof DataAccessError || error instanceof IdentityError) &&
      ['authorization_denied', 'not_found'].some((code) => code === error.code)
    )
      return null;
    if (
      error instanceof EmployeeInstanceError &&
      error.code === 'instance_archived'
    )
      return null;
    throw error;
  }
}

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
  const needsDiscovery = !query.size || requestedWorkspace?.success;
  if (
    !needsDiscovery &&
    ([...query.keys()].some((key) => query.getAll(key).length !== 1) ||
      !DEntrySelectionInputSchema.safeParse(Object.fromEntries(query)).success)
  )
    return <EmployeeAccountUnavailable status="selection-unavailable" />;
  const auth = await getRequestContext(
    new Request('http://localhost/chatflow/4.0', { headers: await headers() }),
  ).then(
    (context) => ({ context, state: 'checked' as const }),
    (error: unknown) => ({
      context: null,
      state:
        error instanceof IdentityError &&
        ['tenant_context_invalid', 'authorization_denied'].includes(error.code)
          ? ('denied' as const)
          : ('failed' as const),
    }),
  );
  if (auth.state !== 'checked')
    return <EmployeeAccountUnavailable status={auth.state} />;
  if (!auth.context) {
    const next = '/chatflow/4.0' + (query.size ? '?' + query : '');
    redirect('/login?' + new URLSearchParams({ next }));
  }
  if (needsDiscovery) {
    const context = requestedWorkspace?.success
      ? { ...auth.context, workspaceId: requestedWorkspace.data }
      : auth.context;
    if (
      auth.context.workspaceId &&
      auth.context.workspaceId !== context.workspaceId
    )
      return <EmployeeAccountUnavailable status="denied" />;
    try {
      let selection =
        (await restoreSelection(context)) ??
        (await findDEntryEmployee(context));
      if (!selection && context.actor.type === 'user') {
        const workspaceId = await findDEntryCreationWorkspace(context);
        if (workspaceId) {
          selection = await retryPgConcurrency(
            () => prepareDEntryEntryAssignments(context),
            { delaysMs: [80, 160, 240], retryOnUniqueConflict: true },
          );
          if (!selection) {
            if (
              context.sessionId &&
              (await isDEntryFirstEmployee(context, workspaceId))
            ) {
              const [startupAssets] = await Promise.all([
                readStartupProfileAssetUrls(undefined, 'account'),
                primeAccountEntry(
                  { ...context, workspaceId },
                  { workspaceId, phase: 'prepare' },
                ),
              ]);
              return (
                <EmployeeAccountInitialSetup
                  organizationId={context.organizationId}
                  workspaceId={workspaceId}
                  sessionId={context.sessionId}
                  startupAssets={startupAssets}
                />
              );
            }
            // Another tab can finish initial setup after the first read.
            selection = await findDEntryEmployee(context);
            if (!selection)
              return (
                <EmployeeFirstStart
                  organizationId={context.organizationId}
                  workspaceId={workspaceId}
                  viewerId={context.actor.id}
                />
              );
          }
        }
      }
      if (!selection)
        return <EmployeeAccountUnavailable status="selection-unavailable" />;
      query.delete('workspaceId');
      for (const [key, value] of Object.entries(selection))
        query.set(key, value);
    } catch (error) {
      const pg = extractPgConcurrencyError(error);
      if (pg) {
        console.warn('4.0 entry discovery hit PostgreSQL concurrency error', {
          sqlState: pg.code,
          ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
          ...(pg.tableName ? { tableName: pg.tableName } : {}),
        });
      }
      return <EmployeeAccountUnavailable status="failed" />;
    }
  }
  const selection = DEntrySelectionInputSchema.safeParse(
    Object.fromEntries(query),
  );
  if (!selection.success)
    return <EmployeeAccountUnavailable status="selection-unavailable" />;
  if (!selection.data.threadId) {
    const authContext = auth.context;
    try {
      const threadId = await retryPgConcurrency(
        () => findExistingDEntryAccountThread(authContext, selection.data),
        { delaysMs: [60, 120] },
      );
      if (threadId) query.set('threadId', threadId);
      else
        return (
          <EmployeeAccountFirstConversation
            selection={selection.data}
            organizationId={auth.context.organizationId}
            sessionId={auth.context.sessionId}
            startupAssets={await readStartupProfileAssetUrls(
              undefined,
              'account',
            )}
          />
        );
    } catch (error) {
      const pg = extractPgConcurrencyError(error);
      if (pg) {
        console.warn(
          '4.0 entry thread lookup hit PostgreSQL concurrency error',
          {
            sqlState: pg.code,
            ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
            ...(pg.tableName ? { tableName: pg.tableName } : {}),
          },
        );
      }
      const denied =
        (error instanceof DataAccessError || error instanceof IdentityError) &&
        ['authorization_denied', 'not_found'].some(
          (code) => code === error.code,
        );
      return (
        <EmployeeAccountUnavailable status={denied ? 'denied' : 'failed'} />
      );
    }
  }
  const threadId = query.get('threadId');
  const { organizationId, sessionId } = auth.context;
  if (
    !threadId ||
    !sessionId ||
    (auth.context.workspaceId &&
      auth.context.workspaceId !== selection.data.workspaceId)
  )
    return <EmployeeAccountUnavailable status="denied" />;
  const existing = { ...selection.data, threadId };
  const [startupAssets] = await Promise.all([
    readStartupProfileAssetUrls(undefined, 'account'),
    primeAccountEntry(
      { ...auth.context, workspaceId: existing.workspaceId },
      {
        selection: existing,
      },
    ),
  ]);
  return (
    <EmployeeAccountOpening
      href={'/chatflow/4.0/account?' + query}
      selection={existing}
      organizationId={organizationId}
      sessionId={sessionId}
      startupAssets={startupAssets}
    />
  );
}
