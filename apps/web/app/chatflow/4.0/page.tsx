import {
  DEntrySelectionInputSchema,
  UuidSchema,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { headers } from 'next/headers';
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

const entryPath = '/chatflow/4.0';

function entryReadFailure(error: unknown) {
  if (error instanceof DataAccessError) {
    if (error.code === 'authentication_required') return 'sign-in';
    if (error.code === 'authorization_denied' || error.code === 'not_found')
      return 'denied';
  }
  if (error instanceof IdentityError) {
    if (error.code === 'authentication_failed') return 'sign-in';
    if (
      error.code === 'tenant_context_invalid' ||
      error.code === 'authorization_denied'
    )
      return 'denied';
  }
  if (
    error instanceof EmployeeInstanceError &&
    error.code === 'instance_archived'
  )
    return 'denied';
  const pg = extractPgConcurrencyError(error);
  if (pg)
    console.warn('4.0 entry read hit PostgreSQL concurrency error', {
      sqlState: pg.code,
      ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
      ...(pg.tableName ? { tableName: pg.tableName } : {}),
    });
  return 'failed';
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
  const originalQuery = query.toString();
  const duplicate = query.size !== new Set(query.keys()).size;
  const openError = query.get('openError');
  query.delete('openError');
  const requestedWorkspace =
    query.size === 1 && query.has('workspaceId')
      ? UuidSchema.safeParse(query.get('workspaceId'))
      : undefined;
  const parsed =
    query.size > 0 && !requestedWorkspace
      ? DEntrySelectionInputSchema.safeParse(Object.fromEntries(query))
      : undefined;
  const invalid =
    duplicate ||
    (openError !== null && openError !== 'denied' && openError !== 'failed') ||
    (query.size > 0 && !requestedWorkspace?.success && !parsed?.success);
  const nextQuery = invalid ? originalQuery : query.toString();
  const next = entryPath + (nextQuery ? '?' + nextQuery : '');
  const signIn = () => redirect('/login?' + new URLSearchParams({ next }));

  let context;
  try {
    context = await getRequestContext(
      new Request('http://localhost' + entryPath, { headers: await headers() }),
    );
  } catch (error) {
    const status = entryReadFailure(error);
    if (status === 'sign-in') return signIn();
    return <EmployeeAccountUnavailable status={status} />;
  }
  if (!context) return signIn();
  if (invalid)
    return <EmployeeAccountUnavailable status="selection-unavailable" />;

  const reportedFailure =
    openError === 'failed' ? (
      <EmployeeAccountUnavailable status="failed" retryTo={next} />
    ) : openError === 'denied' ? (
      <EmployeeAccountUnavailable status="denied" />
    ) : null;
  if (!query.size && reportedFailure) return reportedFailure;

  const workspaceId = requestedWorkspace?.success
    ? requestedWorkspace.data
    : parsed?.data?.workspaceId;
  const account = context;
  const { organizationId, sessionId } = account;

  async function recoverDefault() {
    // The selector from the failed request grants no scope. Just check whether
    // this login has an entry. Provisioning and opening belong to the clean URL.
    try {
      if (
        !(await findDEntryEmployee(account)) &&
        !(await findDEntryCreationWorkspace(account))
      )
        return <EmployeeAccountUnavailable status="denied" />;
    } catch (error) {
      const status = entryReadFailure(error);
      if (status === 'sign-in') return signIn();
      return <EmployeeAccountUnavailable status={status} />;
    }
    redirect(entryPath);
  }

  if (workspaceId && account.workspaceId && account.workspaceId !== workspaceId)
    return recoverDefault();

  let selection: DEntrySelectionInput | null = parsed?.data ?? null;
  let threadId = selection?.threadId;
  try {
    if (!selection) {
      const scope =
        workspaceId && workspaceId !== account.workspaceId
          ? { ...account, workspaceId }
          : account;
      selection = await findDEntryEmployee(scope);
      if (!selection) {
        const creationWorkspace = await findDEntryCreationWorkspace(scope);
        if (!creationWorkspace)
          return scope === account ? (
            <EmployeeAccountUnavailable status="denied" />
          ) : (
            recoverDefault()
          );
        if (reportedFailure) return reportedFailure;
        selection = await retryPgConcurrency(
          () => prepareDEntryEntryAssignments(scope),
          { delaysMs: [80, 160, 240], retryOnUniqueConflict: true },
        );
        if (!selection) {
          if (
            sessionId &&
            (await isDEntryFirstEmployee(scope, creationWorkspace))
          ) {
            const [startupAssets] = await Promise.all([
              readStartupProfileAssetUrls(undefined, 'account'),
              primeAccountEntry(
                { ...scope, workspaceId: creationWorkspace },
                { workspaceId: creationWorkspace, phase: 'prepare' },
              ),
            ]);
            return (
              <EmployeeAccountInitialSetup
                key={sessionId + ':' + creationWorkspace}
                organizationId={organizationId}
                workspaceId={creationWorkspace}
                sessionId={sessionId}
                startupAssets={startupAssets}
              />
            );
          }
          // Another tab can finish initial setup after the first read.
          selection = await findDEntryEmployee(scope);
          if (!selection)
            return (
              <EmployeeFirstStart
                organizationId={organizationId}
                workspaceId={creationWorkspace}
                viewerId={account.actor.id}
              />
            );
        }
      }
    }

    const target = selection;
    if (threadId)
      await retryPgConcurrency(
        () => requireDEntryNativeIdentity(account, target),
        {
          delaysMs: [60, 120],
        },
      );
    else
      threadId =
        (await retryPgConcurrency(
          () => findExistingDEntryAccountThread(account, target),
          { delaysMs: [60, 120] },
        )) ?? undefined;
  } catch (error) {
    const status = entryReadFailure(error);
    if (status === 'sign-in') return signIn();
    if (status === 'denied' && workspaceId) return recoverDefault();
    if (status === 'failed' && openError === 'failed')
      return <EmployeeAccountUnavailable status="failed" retryTo={next} />;
    return <EmployeeAccountUnavailable status={status} />;
  }

  // A downstream error on a still-owned selection stops this attempt. Retrying
  // explicitly drops the error marker. An expired login also drops it from next.
  if (reportedFailure) return reportedFailure;
  if (!threadId)
    return (
      <EmployeeAccountFirstConversation
        key={sessionId + ':' + selection.employeeInstanceId}
        selection={selection}
        organizationId={organizationId}
        sessionId={sessionId}
        startupAssets={await readStartupProfileAssetUrls(undefined, 'account')}
      />
    );
  if (!sessionId) return <EmployeeAccountUnavailable status="denied" />;
  const existing = { ...selection, threadId };
  const [startupAssets] = await Promise.all([
    readStartupProfileAssetUrls(undefined, 'account'),
    primeAccountEntry(
      { ...account, workspaceId: existing.workspaceId },
      { selection: existing },
    ),
  ]);
  return (
    <EmployeeAccountOpening
      key={sessionId + ':' + threadId}
      href={entryPath + '/account?' + new URLSearchParams(existing)}
      selection={existing}
      organizationId={organizationId}
      sessionId={sessionId}
      startupAssets={startupAssets}
    />
  );
}
