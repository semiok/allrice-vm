import { IdentityError } from '@allrice/database';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  accountEntryFailureStatus,
  parseAccountEntryQuery,
} from '../../../lib/d-entry/account-workbench-http';
import { getRequestContext } from '../../../lib/identity/session';
import { EmployeeAccountUnavailable } from './employee-entry-status';
import { EmployeeAccountEntry } from './employee-entry-transition';

export default async function EmployeeNativeEntryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const path = '/';
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value)
      ? value
      : value === undefined
        ? []
        : [value])
      query.append(key, item);
  }
  const parsed = parseAccountEntryQuery(query);
  const nextQuery = parsed ? parsed.selectors.toString() : query.toString();
  const next = path + (nextQuery ? '?' + nextQuery : '');
  const signIn = () => redirect('/login?' + new URLSearchParams({ next }));

  try {
    const context = await getRequestContext(
      new Request('http://localhost' + path, { headers: await headers() }),
      undefined,
      undefined,
      true,
    );
    if (context) {
      // The account endpoint checks authority again at HTTP publication. The
      // entry HTML and RSC payload contain no login or discovered selection.
      // The browser resolves its draft or exact restore in the cookie scope.
      return parsed ? (
        <EmployeeAccountEntry />
      ) : (
        <EmployeeAccountUnavailable status="selection-unavailable" />
      );
    }
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'account_disabled')
      return <EmployeeAccountEntry />;
    const status = accountEntryFailureStatus(error);
    if (status === 'failed') return <EmployeeAccountEntry initiallyFailed />;
    if (status === 'denied')
      return parsed ? (
        <EmployeeAccountEntry />
      ) : (
        <EmployeeAccountUnavailable status={status} />
      );
  }
  return signIn();
}
