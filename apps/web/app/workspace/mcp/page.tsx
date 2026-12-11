import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { DataAccessError, resolveWorkspaceId } from '@allrice/database';
import { getRequestContext } from '../../../lib/identity/session';
import styles from './connected-apps.module.css';

export const dynamic = 'force-dynamic';

export default async function WorkspaceMcpPage({
  searchParams,
}: {
  searchParams?: Promise<{ workspaceId?: string; connectionId?: string }>;
} = {}) {
  const requestHeaders = await headers();
  const context = await getRequestContext(
    new Request('http://localhost/workspace/mcp', { headers: requestHeaders }),
  );
  if (!context) redirect('/login');
  // Email/password sessions are organization-scoped until a workspace is
  // selected. Resolve an accessible workspace without provisioning employees
  // or writing workspace state merely by visiting the settings page.
  let workspaceId: string;
  try {
    const requested = (await searchParams)?.workspaceId;
    workspaceId = requested
      ? await resolveWorkspaceId(context, requested)
      : await resolveWorkspaceId(context);
  } catch (error) {
    if (
      !(error instanceof DataAccessError) ||
      error.code !== 'authorization_denied'
    )
      throw error;
    return (
      <main className={styles.page}>
        <Link href="/chatflow/4.0">返回工作台</Link>
        <p role="alert">当前租户没有你可访问的工作区，无法管理应用连接。</p>
      </main>
    );
  }
  if (
    !context.memberships.some(
      (m) =>
        m.active &&
        m.userId === context.actor.id &&
        m.organizationId === context.organizationId &&
        (m.workspaceId === null || m.workspaceId === workspaceId) &&
        ['admin', 'member'].includes(m.role),
    )
  )
    return (
      <main className={styles.page}>
        <Link href="/chatflow/4.0">返回工作台</Link>
        <p role="alert">当前账号没有此工作区的应用连接权限。</p>
      </main>
    );
  // Keep old bookmarks and in-flight authorizations on the 4.2 native entry.
  redirect('/chatflow/4.0?' + new URLSearchParams({ workspaceId }));
}
