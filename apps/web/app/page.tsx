import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { AppearanceScript } from '../components/theme/appearance-script';
import { resolvePortal } from '../lib/portal/config';
import EmployeeNativeEntryPage from './chatflow/4.0/employee-entry-page';

export const dynamic = 'force-dynamic';

export default async function HomePage(
  props: Parameters<typeof EmployeeNativeEntryPage>[0],
) {
  if (resolvePortal((await headers()).get('host'))?.kind === 'platform_admin')
    redirect('/runtime-console');
  return (
    <>
      <AppearanceScript />
      <EmployeeNativeEntryPage {...props} />
    </>
  );
}
