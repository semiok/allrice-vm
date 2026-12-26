'use client';
import { SelectField } from '../../components/select-field';
import { AdminButton } from '../../components/admin/admin-ui';

import { useEffect, useState } from 'react';
import {
  PLATFORM_WORK_MODELS,
  PLATFORM_WORK_MODEL_LABELS,
  type PlatformModelSettings,
} from '@allrice/contracts';
import styles from './governance-console.module.css';
import { ImageOperationsPanel } from './image-operations-panel';

export function PlatformModelSettingsPanel({
  showWorkModel = true,
}: { showWorkModel?: boolean } = {}) {
  const [settings, setSettings] = useState<PlatformModelSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function load() {
    const response = await fetch('/api/v1/admin/platform-model-settings', {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('暂时无法读取平台模型配置');
    setSettings((await response.json()).settings);
  }
  useEffect(() => {
    void load().catch((error) => setNotice(error.message));
  }, []);
  async function save() {
    if (!settings || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const response = await fetch('/api/v1/admin/platform-model-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: settings.revision,
          configuration: settings.configuration,
        }),
      });
      const body = await response.json();
      if (!response.ok)
        throw new Error(body.error?.message ?? '保存失败，请重试');
      setSettings(body.settings);
      setNotice('已保存，原生员工工作台在 Worker 下次启动后使用此设置。');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }
  const configuration = settings?.configuration;
  return (
    <section className={styles.quota} aria-label="平台模型配置">
      <h2>{showWorkModel ? '平台模型配置' : 'Codex 出图设置'}</h2>
      {showWorkModel && (
        <p>所有员工共用下方 Codex 订阅授权，自动使用这里的模型。</p>
      )}
      {settings && configuration ? (
        <div className={styles.quotaForm}>
          {showWorkModel && (
            <>
              <label>
                对话与理解
                <SelectField
                  aria-label="对话与理解模型"
                  value={configuration.workModel}
                  disabled={busy}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      configuration: {
                        ...configuration,
                        workModel: event.target
                          .value as typeof configuration.workModel,
                      },
                    })
                  }
                >
                  {PLATFORM_WORK_MODELS.map((model) => (
                    <option key={model} value={model}>
                      {PLATFORM_WORK_MODEL_LABELS[model]}
                    </option>
                  ))}
                </SelectField>
              </label>
              <label>
                推理强度
                <SelectField
                  aria-label="推理强度"
                  value={configuration.reasoningEffort}
                  disabled={busy}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      configuration: {
                        ...configuration,
                        reasoningEffort: event.target
                          .value as typeof configuration.reasoningEffort,
                      },
                    })
                  }
                >
                  <option value="low">低</option>
                  <option value="medium">中</option>
                  <option value="high">高</option>
                  <option value="xhigh">极高</option>
                </SelectField>
              </label>
            </>
          )}
          <label>
            图片生成与编辑
            <SelectField
              aria-label="图片模型"
              value={
                configuration.imagesEnabled ? configuration.imageModel : ''
              }
              disabled={busy}
              onChange={(event) =>
                setSettings({
                  ...settings,
                  configuration: {
                    ...configuration,
                    imagesEnabled: Boolean(event.target.value),
                    imageModel: event.target.value
                      ? (event.target.value as typeof configuration.imageModel)
                      : configuration.imageModel,
                  },
                })
              }
            >
              <option value="">暂不开启</option>
              <option value="auto">自动选择（推荐）</option>
              <option value="gpt-image-2.5-flare">
                固定使用 Flare · 速度优先
              </option>
              <option value="gpt-image-2.5-sunburst">
                固定使用 Sunburst · 质量优先
              </option>
            </SelectField>
          </label>
          <div className={styles.formActions}>
            <AdminButton
              variant="primary"
              type="button"
              disabled={busy}
              onClick={() => void save()}
            >
              {busy ? '保存中…' : '保存配置'}
            </AdminButton>
            <AdminButton
              variant="quiet"
              icon="refresh"
              type="button"
              disabled={busy}
              onClick={() =>
                void load().catch((error) => setNotice(error.message))
              }
            >
              刷新配置
            </AdminButton>
          </div>
        </div>
      ) : (
        <p>正在读取配置…</p>
      )}
      {notice ? <p role="status">{notice}</p> : null}
      <p>
        自动选择：日常出图、快速草稿使用 Flare；精细编辑、较高画质要求使用
        Sunburst。也可以在聊天中指定模型，共用现有订阅，无需另行授权。
      </p>
      <ImageOperationsPanel />
    </section>
  );
}
