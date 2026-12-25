'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  OrganizationFeishuAppSchema,
  type OrganizationFeishuApp,
  type OrganizationFeishuChange,
} from '@allrice/contracts';
import { AdminButton, AdminStatus } from '../../components/admin/admin-ui';
import { organizationApi, organizationErrorMessage } from './organization-api';
import styles from './organization-administration.module.css';

export function OrganizationFeishuAppSettings({
  organizationId,
  onBusy,
  onDirty,
}: {
  organizationId: string;
  onBusy: (busy: boolean) => void;
  onDirty: (dirty: boolean) => void;
}) {
  const endpoint =
    '/api/v1/admin/organizations/' +
    encodeURIComponent(organizationId) +
    '/feishu-app';
  const lifetime = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const [app, setApp] = useState<OrganizationFeishuApp>();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner;
    void organizationApi(endpoint, 'GET', undefined, owner.signal)
      .then((value) => {
        if (!owner.signal.aborted)
          setApp(OrganizationFeishuAppSchema.parse(value));
      })
      .catch((cause) => {
        if (!owner.signal.aborted) setError(organizationErrorMessage(cause));
      });
    return () => {
      owner.abort();
      onBusy(false);
      onDirty(false);
    };
  }, [attempt, endpoint, onBusy, onDirty]);

  const [busy, setBusy] = useState(false);
  async function save(change: OrganizationFeishuChange) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || saving.current) return;
    saving.current = true;
    setBusy(true);
    onBusy(true);
    setError('');
    setNotice('');
    try {
      const value = await organizationApi(endpoint, 'PUT', change, signal);
      signal.throwIfAborted();
      setApp(OrganizationFeishuAppSchema.parse(value));
      setEditing(false);
      onDirty(false);
      setNotice(
        change.action === 'credentials'
          ? '飞书应用已保存。'
          : change.enabled
            ? '企业飞书应用已启用。'
            : '企业飞书应用已停用。',
      );
    } catch (cause) {
      if (!signal.aborted) setError(organizationErrorMessage(cause));
    } finally {
      saving.current = false;
      if (!signal.aborted) {
        setBusy(false);
        onBusy(false);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app) return;
    const fields = new FormData(event.currentTarget);
    void save({
      action: 'credentials',
      appId: String(fields.get('appId') ?? '').trim(),
      appSecret: String(fields.get('appSecret') ?? '').trim(),
      expectedRevision: app.revision,
    });
  }

  const configured = !!app?.appId;
  return (
    <section
      className={styles.feishuSection}
      aria-labelledby="company-feishu-heading"
    >
      <header className={styles.sectionHeader}>
        <div className={styles.sectionTitle}>
          <h3 id="company-feishu-heading">企业飞书应用</h3>
          {app && (
            <AdminStatus tone={app.enabled ? 'success' : 'muted'}>
              {configured ? (app.enabled ? '已启用' : '已停用') : '未配置'}
            </AdminStatus>
          )}
        </div>
        {app && configured && (
          <Switch
            checked={app.enabled}
            label="启用企业飞书"
            disabled={editing || busy}
            onChange={(enabled) =>
              void save({
                action: 'enabled',
                enabled,
                expectedRevision: app.revision,
              })
            }
          />
        )}
      </header>
      {!app && !error && (
        <p role="status" className={styles.meta}>
          正在读取飞书应用配置…
        </p>
      )}
      {app && (
        <>
          <p className={styles.meta}>
            启用后，员工可在工作台连接公司的飞书应用。停用或更换凭据后，员工需要重新绑定。
          </p>
          {editing || !configured ? (
            <form
              className={styles.form}
              onSubmit={submit}
              onChange={() => onDirty(true)}
            >
              <fieldset disabled={busy}>
                <label>
                  App ID
                  <input
                    name="appId"
                    defaultValue={app.appId ?? ''}
                    placeholder="cli_…"
                    maxLength={128}
                    required
                  />
                </label>
                <label>
                  App Secret
                  <input
                    name="appSecret"
                    type="password"
                    autoComplete="new-password"
                    placeholder="输入新的 App Secret"
                    maxLength={512}
                    required
                  />
                </label>
                <div className={styles.dialogFooter}>
                  {configured && (
                    <AdminButton
                      type="button"
                      onClick={() => {
                        setEditing(false);
                        setError('');
                        onDirty(false);
                      }}
                    >
                      取消
                    </AdminButton>
                  )}
                  <AdminButton type="submit" variant="primary">
                    {busy
                      ? '正在校验…'
                      : configured
                        ? '保存新凭据'
                        : '校验并保存'}
                  </AdminButton>
                </div>
              </fieldset>
            </form>
          ) : (
            <div className={styles.actions}>
              <span className={styles.meta}>App ID</span>
              <code className={styles.feishuAppId}>{app.appId}</code>
              <AdminButton
                disabled={busy}
                onClick={() => {
                  setEditing(true);
                  setNotice('');
                  setError('');
                }}
              >
                更换凭据
              </AdminButton>
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {error && !app && (
        <AdminButton
          onClick={() => {
            setError('');
            setAttempt((value) => value + 1);
          }}
        >
          重试
        </AdminButton>
      )}
      {notice && (
        <p role="status" className={styles.meta}>
          {notice}
        </p>
      )}
    </section>
  );
}
