'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  WorkAutomationViewSchema,
  type WorkAutomation,
} from '@allrice/contracts';
import type { z } from 'zod';
import {
  settingsAccessLost,
  settingsLoginHeaders,
  useSettingsLoginScope,
  type ScopedSettingsLogin,
} from './use-personal-preferences';
import styles from './sidebar-settings.module.css';

const choices = [
  {
    key: 'cloud',
    title: '云端自动工作',
    description: '自动处理文档、计算、网页和应用任务。关闭后，执行前逐次确认。',
  },
  {
    key: 'computer',
    title: '电脑自动工作',
    description: '在已授权范围内执行本地操作。关闭后，执行前逐次确认。',
  },
] as const;
type View = z.infer<typeof WorkAutomationViewSchema>;
type Props = {
  workspaceId: string;
  capabilities?: ReactNode;
  onCapabilitiesChange?: () => void;
};

export function WorkAutomationSettings(props: Props) {
  const { snapshot, retry } = useSettingsLoginScope(props.workspaceId);
  return (
    <WorkspaceWorkAutomationSettings
      key={`${props.workspaceId}/${snapshot?.login?.sessionId}`}
      {...props}
      login={snapshot?.login}
      loginError={snapshot?.error}
      retryLogin={retry}
    />
  );
}

function WorkspaceWorkAutomationSettings({
  workspaceId,
  capabilities,
  onCapabilitiesChange,
  login,
  loginError,
  retryLogin,
}: Props & {
  login: ScopedSettingsLogin | undefined;
  loginError: string | undefined;
  retryLogin: () => void;
}) {
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<keyof WorkAutomation | null>(null);
  const [failure, setError] = useState('');
  const write = useRef<AbortController | null>(null);
  const error = loginError ?? failure;
  const endpoint = `/api/v1/me/work-automation?workspaceId=${encodeURIComponent(workspaceId)}`;
  useEffect(() => {
    if (!login) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, login.signal]);
    void fetch(endpoint, {
      cache: 'no-store',
      signal,
      headers: settingsLoginHeaders(login),
    })
      .then(async (response) => {
        if (signal.aborted) return;
        if (settingsAccessLost(response.status)) setView(null);
        const body = await response.json();
        if (!response.ok)
          throw Error(body.error?.message ?? '暂时无法读取工作方式。');
        const value = WorkAutomationViewSchema.parse(body);
        if (value.workspaceId !== workspaceId)
          throw Error('工作区已变化，请重新打开设置。');
        if (!signal.aborted) setView(value);
      })
      .catch((cause) => {
        if (!signal.aborted)
          setError(cause instanceof Error ? cause.message : '读取失败');
      });
    return () => {
      controller.abort();
      write.current?.abort();
    };
  }, [endpoint, login, workspaceId]);
  async function toggle(capability: keyof WorkAutomation, enabled: boolean) {
    if (!login || login.signal.aborted || !view?.editable || write.current)
      return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, login.signal]);
    write.current = controller;
    setBusy(capability);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'PATCH',
        signal,
        headers: {
          'Content-Type': 'application/json',
          ...settingsLoginHeaders(login),
        },
        body: JSON.stringify({
          expectedRevision: view.revision,
          capability,
          enabled,
        }),
      });
      if (signal.aborted) return;
      if (settingsAccessLost(response.status)) setView(null);
      const body = await response.json();
      if (!response.ok)
        throw Error(body.error?.message ?? '设置未保存，请刷新后重试。');
      const value = WorkAutomationViewSchema.parse(body);
      if (value.workspaceId !== workspaceId) throw Error('工作区已变化。');
      if (!signal.aborted) {
        setView(value);
        onCapabilitiesChange?.();
      }
    } catch (cause) {
      if (!signal.aborted)
        setError(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      if (write.current === controller) write.current = null;
      if (!signal.aborted) setBusy(null);
    }
  }
  return (
    <section
      aria-label="工作方式设置"
      className={styles.workAutomation}
      aria-busy={busy !== null}
    >
      <p className={styles.settingsIntro}>
        选择员工执行任务时，哪些操作可以直接完成。
      </p>
      {error ? (
        <p role="alert">
          {error}{' '}
          <Button variant="outline" onClick={retryLogin}>
            重新读取
          </Button>
        </p>
      ) : null}
      {!view && !error ? <p role="status">正在读取工作方式…</p> : null}
      {view ? (
        <>
          {!view.editable ? (
            <p>只读成员可以查看设置；当前身份不能发起执行。</p>
          ) : null}
          {choices.map((choice) => (
            <div key={choice.key} className={styles.capabilitySetting}>
              <div>
                <strong>{choice.title}</strong>
                <p>{choice.description}</p>
                {busy === choice.key && <small role="status">正在保存…</small>}
              </div>
              <Switch
                label={choice.title}
                checked={view.settings[choice.key]}
                disabled={busy !== null || !view.editable}
                onChange={(enabled) => void toggle(choice.key, enabled)}
              />
            </div>
          ))}
        </>
      ) : null}
      <p className={styles.settingsFootnote}>
        仅影响当前工作区的后续任务。新增账号、文件夹或扩大操作范围时，员工会向你确认。进行中的工作可在任务中停止。
      </p>
      {capabilities}
    </section>
  );
}
