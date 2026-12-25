// Isolated Chromium entry with the login page's markup and styles; not a Next route.
import { createRoot } from 'react-dom/client';
import { LoginForm } from '../app/login/login-form';
import { LoginWorkspace } from '../app/login/login-workspace';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '../app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
import '../app/styles/auth.css';
import '../app/styles/focus.css';
import '../app/login/login-v1.css';

const params = new URLSearchParams(location.search);
const entry = {
  employee: true,
  employeeHost: params.get('employeeHost') ?? '',
  adminHost: params.get('adminHost') ?? '',
};
if (params.get('theme') === 'dark')
  document.body.setAttribute('data-ds-dark-theme', '');
createRoot(document.getElementById('root')!).render(
  <LoginWorkspace title="登录工作台" subtitle="欢迎回来，使用你的账号继续。">
    <LoginForm entry={entry} />
  </LoginWorkspace>,
);
