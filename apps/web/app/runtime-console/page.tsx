import {
  installationAllows,
  platformAdminLoginPath,
} from '@allrice/contracts/deployment';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { authenticatePlatformSession } from '@allrice/database';
import { feishuMcpDeploymentEnabled } from '@allrice/database/mcp-services';
import { sessionCookieName } from '../../lib/identity/session';
import { employeePortalAuthority } from '../../lib/portal/config';
import { deploymentPortal } from '../../server/portal-hosts.mjs';
import { RuntimeConsole } from './runtime-console';

export const dynamic = 'force-dynamic';

export default async function RuntimeConsolePage() {
  const portal = deploymentPortal();
  if (portal) {
    const token = (await cookies()).get(sessionCookieName())?.value;
    if (!token || !(await authenticatePlatformSession(token)))
      redirect(platformAdminLoginPath('/runtime-console'));
  }
  return (
    <RuntimeConsole
      employeeHost={employeePortalAuthority()}
      feishuAppEnabled={feishuMcpDeploymentEnabled()}
      materialsScienceEnabled={installationAllows('materialsScience')}
    />
  );
}
