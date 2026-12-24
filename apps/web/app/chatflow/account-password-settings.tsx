'use client';

import { WorkbenchToastNotice } from './workbench-panel-alert';
import { useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Button,
  DisclosureRow,
  IconShieldOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import { clearLoginOnLogout } from '../../lib/d-entry/account-draft-handoff';
import { finishAccountDraftCleanup } from '../../../../packages/dsh-web-composition/src/employee-draft-cleanup';
import styles from './account-password-settings.module.css';

// The server may have changed the password and ended this session before the
// reply was lost; never claim it was not changed.
const resultUnknown = '修改结果待确认，请重新登录，确认新密码是否生效。';
const empty = { currentPassword: '', newPassword: '', confirmPassword: '' };

type AccountPasswordScope = {
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly onChanged: () => Promise<void>;
};

export function AccountPasswordSettings({
  scope,
  nativeSettings = false,
}: { scope?: AccountPasswordScope; nativeSettings?: boolean } = {}) {
  const [open, setOpen] = useState(false);
  // Kept here so folding the section does not clear what was typed.
  const [values, setValues] = useState(empty);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const field = (name: keyof typeof empty) => ({
    name,
    value: values[name],
    onChange: (event: ChangeEvent<HTMLInputElement>) =>
      setValues((current) => ({ ...current, [name]: event.target.value })),
  });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (scope?.signal.aborted || pending) return;
    if (values.newPassword !== values.confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setPending(true);
    setError('');
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed = false;
    try {
      if (scope) settle = beginEmployeePageWrite(document);
      const response = await fetch('/api/v1/auth/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(scope && { 'x-allrice-expected-session-id': scope.sessionId }),
        },
        signal: scope?.signal,
        body: JSON.stringify({
          currentPassword: values.currentPassword,
          newPassword: values.newPassword,
        }),
      });
      if (scope?.signal.aborted) return;
      if (!response.ok) {
        confirmed = response.status < 500;
        setError(
          response.status === 401
            ? '当前密码不正确，或登录已过期。'
            : response.status < 500
              ? '密码没有改成，请检查填写的内容后再试。'
              : resultUnknown,
        );
        return;
      }
      if (scope) await scope.onChanged();
      else {
        await finishAccountDraftCleanup(() => clearLoginOnLogout(response));
        window.location.assign('/login');
      }
      confirmed = true;
    } catch {
      if (!scope?.signal.aborted) setError(resultUnknown);
    } finally {
      settle?.(confirmed);
      if (!scope?.signal.aborted) setPending(false);
    }
  }
  return (
    <div
      className={
        nativeSettings ? styles.nativePasswordRow : styles.settingsFold
      }
    >
      <DisclosureRow
        icon={<IconShieldOutlineRegular size={14} />}
        title="修改登录密码"
        open={open}
        expandable
        expandOnRowClick
        onToggle={() => setOpen((value) => !value)}
        titleClassName={
          nativeSettings ? styles.nativePasswordTitle : styles.settingsFoldTitle
        }
      >
        {open && (
          <div
            className={
              nativeSettings
                ? styles.nativePasswordBody
                : styles.settingsFoldBody
            }
          >
            <p>修改后，请在各设备上使用新密码重新登录。</p>
            <form
              className={
                nativeSettings ? styles.nativePasswordForm : styles.passwordForm
              }
              onSubmit={submit}
            >
              <label>
                当前密码
                <Input
                  {...field('currentPassword')}
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </label>
              <label>
                新密码
                <Input
                  {...field('newPassword')}
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={256}
                  required
                />
              </label>
              <label>
                确认新密码
                <Input
                  {...field('confirmPassword')}
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={256}
                  required
                />
              </label>
              {error && (
                <WorkbenchToastNotice tone="danger">
                  {error}
                </WorkbenchToastNotice>
              )}
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={pending}
              >
                {pending ? '正在保存…' : '修改密码并重新登录'}
              </Button>
            </form>
          </div>
        )}
      </DisclosureRow>
    </div>
  );
}
