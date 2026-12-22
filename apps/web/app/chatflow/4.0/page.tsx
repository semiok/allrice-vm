import { redirect } from 'next/navigation';
import { stripLegacyWorkbenchSelectors } from '../../../lib/d-entry/account-workbench-http';

export const dynamic = 'force-dynamic';

export default async function LegacyWorkbenchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value)
      ? value
      : value === undefined
        ? []
        : [value])
      query.append(key, item);
  }
  const canonical = stripLegacyWorkbenchSelectors(query);
  redirect(canonical.size ? '/?' + canonical : '/');
}
