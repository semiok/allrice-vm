import { headers } from 'next/headers';
import {
  adminPortalAuthority,
  employeePortalAuthority,
  isEmployeePortalHost,
  portalAuthEnabled,
  portalPublicView,
  resolvePortal,
} from '../../lib/portal/config';
import { LoginForm } from './login-form';
import { buildLoginFallbackScript } from './login-fallback-script';
import { LoginWorkspace } from './login-workspace';
import '../styles/auth.css';

export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  const host = (await headers()).get('host');
  const portal = portalAuthEnabled() ? resolvePortal(host) : null;
  const publicPortal = portal ? portalPublicView(portal) : null;
  const bootstrap = publicPortal
    ? {
        username: publicPortal.username,
        homePath: publicPortal.homePath,
      }
    : undefined;
  const entry = {
    employee: isEmployeePortalHost(host),
    employeeHost: employeePortalAuthority(),
    adminHost: adminPortalAuthority(),
  };
  const fallbackScript = buildLoginFallbackScript({ bootstrap, entry });
  return (
    <LoginWorkspace
      title={publicPortal?.title ?? '登录工作台'}
      subtitle={
        publicPortal?.homePath === '/runtime-console'
          ? publicPortal.subtitle
          : '欢迎回来，使用你的账号继续。'
      }
    >
      <LoginForm bootstrap={bootstrap} entry={entry} />
      <script dangerouslySetInnerHTML={{ __html: fallbackScript }} />
    </LoginWorkspace>
  );
}
