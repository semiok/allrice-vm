'use client';

import { flushSync } from 'react-dom';
import {
  IconWarningOutlineRegular,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { loginLandingSessionParam, UuidSchema } from '@allrice/contracts';
import {
  accountDraftStorageLayout,
  clearLoginDraftHandoffs,
} from '../../lib/d-entry/account-draft-handoff';
import {
  authLoginPath,
  broadcastAuthEpoch,
  finishFallbackLoginDraftCleanup,
  createAuthAuthoritySourceId,
  subscribeAuthEpoch,
  readBrowserLoginReceipt,
} from '../../lib/d-entry/auth-authority-broadcast';
import {
  presentAccountDisabledIntent,
  takeAccountDisabledIntent,
} from '../../lib/d-entry/auth-revocation-boundary';
import { loginDestination } from '../../lib/portal/login-destination';
import { portalNavigationPatterns } from '../../lib/portal/navigation-query';
import type { LoginFormElementWithFallback } from './login-fallback-script';
import {
  accountDisabledLoginFailureIndex,
  accountDisabledLoginMessage,
  isAccountDisabledLoginFailure,
  loginFailure,
  loginFallbackCopy,
  loginFallbackError,
  loginUnavailable,
} from './login-failure';

/** Without `entry` the form acts as an employee entry of the shared deployment. */
export function LoginForm(props: {
  bootstrap?: { username: string; homePath: string };
  entry?: { employee: boolean; employeeHost: string; adminHost: string };
}) {
  const entry = props.entry ?? {
    employee: true,
    employeeHost: 'allrice.bplabs.xyz',
    adminHost: 'allrice-admin.bplabs.xyz',
  };
  const formRef = useRef<LoginFormElementWithFallback | null>(null);
  const ownRevokedLogins = useRef(new Set<string>());
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [disabledToast, setDisabledToast] = useState(false);
  const revokedIntent = useRef<string | null | undefined>(undefined);
  const authChanges = useRef(0);
  const [pending, setPending] = useState(false);
  const [ready, setReady] = useState(false);
  const fallbackAuthVersion = useRef(authChanges.current);
  const fallbackEntry = useRef(entry);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    subscribeAuthEpoch({
      sourceId: createAuthAuthoritySourceId(),
      signal,
      onAuthEpochChanged(message) {
        if (message.kind === 'login') {
          authChanges.current++;
          revokedIntent.current = null;
          setDisabledToast(false);
        }
      },
    });
    revokedIntent.current ??= takeAccountDisabledIntent() ?? null;
    const intent = revokedIntent.current;
    if (intent)
      void presentAccountDisabledIntent(intent, signal, () => {
        if (revokedIntent.current !== intent) return false;
        flushSync(() => setDisabledToast(true));
        return true;
      })
        .catch(() => {})
        .finally(() => {
          if (!signal.aborted && revokedIntent.current === intent)
            revokedIntent.current = null;
        });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const fallback = formRef.current?.__allriceLoginFallback;
    if (!fallback) {
      setReady(true);
      return;
    }
    const handoff = fallback.handoff();
    setShowPassword(handoff.showPassword);
    if (
      handoff.failure === accountDisabledLoginFailureIndex &&
      !handoff.inline
    ) {
      if (authChanges.current === fallbackAuthVersion.current)
        setDisabledToast(true);
    } else if (handoff.failure >= 0)
      setError(loginFallbackError(handoff.failure, fallbackEntry.current));
    if (handoff.submission) setPending(true);
    setReady(true);
    if (handoff.submission !== 1) return;
    return handoff.onSettled((result) => {
      if (!result.ok) {
        if (result.failure === accountDisabledLoginFailureIndex) {
          if (authChanges.current === fallbackAuthVersion.current)
            setDisabledToast(true);
        } else
          setError(
            loginFallbackError(result.failure ?? 0, fallbackEntry.current),
          );
        setPending(false);
      }
    });
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || pending) return;
    const authVersion = authChanges.current;
    const receipt = readBrowserLoginReceipt();
    revokedIntent.current = null;
    setPending(true);
    setError('');
    setDisabledToast(false);
    const data = new FormData(event.currentTarget);
    try {
      const account = String(data.get('username') ?? '').trim();
      const response = await fetch(authLoginPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(!props.bootstrap && account.includes('@')
            ? { email: account }
            : { username: account }),
          password: data.get('password'),
        }),
      });
      if (response.ok) {
        const result = (await response.json()) as {
          homePath?: string;
          revoked?: string;
          sessionId?: string;
        };
        const revokedLoginSessionId = UuidSchema.safeParse(
          result.revoked,
        ).data?.toLowerCase();
        const pendingRevokedLogins =
          formRef.current?.__allriceLoginFallback?.pendingRevokedLogins ??
          ownRevokedLogins.current;
        if (revokedLoginSessionId)
          pendingRevokedLogins.add(revokedLoginSessionId);
        broadcastAuthEpoch('login', undefined, revokedLoginSessionId);
        if (
          !(await finishFallbackLoginDraftCleanup(
            clearLoginDraftHandoffs,
            pendingRevokedLogins,
          ))
        )
          throw Error(loginUnavailable);
        const destination = new URL(
          loginDestination(
            new URLSearchParams(window.location.search).get('next'),
            result.homePath ?? props.bootstrap?.homePath ?? '/',
            window.location.origin,
            entry.employee || result.homePath === '/',
          ),
          window.location.origin,
        );
        destination.searchParams.set(
          loginLandingSessionParam,
          UuidSchema.parse(result.sessionId),
        );
        window.location.assign(destination.href);
      } else {
        const body = await response.json().catch(() => null);
        if (isAccountDisabledLoginFailure(response.status, body?.error?.code)) {
          if (
            authChanges.current === authVersion &&
            receipt === readBrowserLoginReceipt()
          )
            setDisabledToast(true);
        } else {
          setError(loginFailure(response.status, body?.error?.code, entry));
        }
        setPending(false);
      }
    } catch {
      // Offline, or a success the browser could not read.
      setError(loginUnavailable);
      setPending(false);
    }
  }

  return (
    <form
      ref={formRef}
      method="post"
      onSubmit={submit}
      className="auth-form"
      data-allrice-login-form=""
      data-lf-copy={loginFallbackCopy(entry)}
      data-lf-nav={portalNavigationPatterns}
      data-lf-storage={accountDraftStorageLayout}
      suppressHydrationWarning
    >
      {disabledToast && (
        <Toast
          text={accountDisabledLoginMessage}
          icon={<IconWarningOutlineRegular />}
          onDone={() => setDisabledToast(false)}
        />
      )}
      <label>
        {props.bootstrap?.homePath === '/runtime-console'
          ? '管理员账号'
          : '账号'}
        <input
          name="username"
          type="text"
          autoComplete="username"
          defaultValue={props.bootstrap?.username ?? ''}
          placeholder="输入你的账号"
          required
        />
      </label>
      <label>
        密码
        <span className="auth-password">
          <input
            name="password"
            type={showPassword ? 'text' : 'password'}
            placeholder="输入密码"
            autoComplete="current-password"
            minLength={1}
            required
            suppressHydrationWarning
          />
          <button
            type="button"
            className="auth-password-toggle"
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
            aria-pressed={showPassword}
            onClick={() => {
              if (!ready) return;
              setShowPassword((value) => !value);
            }}
            suppressHydrationWarning
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              aria-hidden="true"
            >
              <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
              <circle cx="12" cy="12" r="3" />
              <path
                d="m3 3 18 18"
                data-lf="slash"
                display={showPassword ? undefined : 'none'}
                suppressHydrationWarning
              />
            </svg>
          </button>
        </span>
      </label>
      <p role="alert" data-lf="err" hidden={!error} suppressHydrationWarning>
        {error || ' '}
      </p>
      <button
        type="submit"
        disabled={!ready || pending}
        className="auth-submit"
        suppressHydrationWarning
      >
        <span>
          <span data-lf="label" suppressHydrationWarning>
            {!ready ? '准备登录…' : pending ? '登录中…' : '登录'}
          </span>
          <span className="auth-submit-target">
            {props.bootstrap?.homePath === '/runtime-console'
              ? '管理控制台'
              : '工作台'}
          </span>
        </span>
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
          data-lf="arrow"
          display={pending ? 'none' : undefined}
          suppressHydrationWarning
        >
          <path d="M4 12h16m-6-6 6 6-6 6" />
        </svg>
      </button>
      <div
        className="auth-hydration-status"
        data-lf="status"
        role="status"
        aria-live="polite"
        hidden
        suppressHydrationWarning
      >
        <span data-lf="msg" suppressHydrationWarning>
          {' '}
        </span>
        <button
          type="button"
          className="auth-hydration-reload"
          data-lf="reload"
          onClick={() => window.location.reload()}
        >
          刷新页面
        </button>
      </div>
    </form>
  );
}
