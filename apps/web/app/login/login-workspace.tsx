import type { ReactNode } from 'react';
import { AllriceMark } from '../../components/allrice-mark';
import { EmployeeShowcase } from './employee-showcase';
import { LoginRelayArt } from './login-relay-art';

export function LoginWorkspace({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <main className="auth-shell auth-workspace">
      <header className="auth-workspace-brand">
        <LoginRelayArt />
        <span className="auth-login-brand">
          <AllriceMark size={28} />
          <span className="auth-login-wordmark">AllRice</span>
        </span>
        <span className="auth-brand-slogan" lang="en">
          Do it right. Make it nice.
        </span>
      </header>
      <EmployeeShowcase />
      <section className="auth-form-panel" aria-labelledby="auth-login-title">
        <div className="auth-panel">
          <h1 id="auth-login-title">{title}</h1>
          <p className="lede">{subtitle}</p>
          {children}
          <p className="auth-form-footnote">还没有账号？请联系你的团队。</p>
        </div>
      </section>
    </main>
  );
}
