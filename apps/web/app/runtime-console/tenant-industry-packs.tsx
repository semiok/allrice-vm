'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AdminOrganizationIndustryPacksResponseSchema,
  type AdminOrganizationIndustryPack,
  type IndustryPackMemoryTierMiB,
  type IndustryPackVolumeHealth,
} from '@allrice/contracts';
import { SelectField } from '../../components/select-field';
import styles from './tenant-administration.module.css';

const VOLUME_HEALTH_LABELS: Record<IndustryPackVolumeHealth, string> = {
  mounted: '外接只读盘已验签就绪',
  pending_host_probe: '已签收清单 · VM 启动时按 #186 底座 fail-closed 验封',
  degraded_missing_disk: '环境盘未就绪 · 计算任务将按 fail-closed 拒绝启动',
};

type PackDraft = {
  enabled: boolean;
  memoryTierMiB: IndustryPackMemoryTierMiB;
  reason: string;
};

function shortDigest(digest: string) {
  return digest.length > 26
    ? `${digest.slice(0, 18)}…${digest.slice(-6)}`
    : digest;
}

export function TenantIndustryPacks({
  organizationId,
  tenantName,
  onDirty,
  onBusy,
}: {
  organizationId: string;
  tenantName: string;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [packs, setPacks] = useState<AdminOrganizationIndustryPack[]>([]);
  const [drafts, setDrafts] = useState<Record<string, PackDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busyPackId, setBusyPackId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const load = useCallback(
    async (options?: { preserveExisting?: boolean }) => {
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      setLoading(true);
      setError('');
      try {
        const response = await fetch(
          `/api/v1/admin/tenants/${encodeURIComponent(organizationId)}/industry-packs`,
          { cache: 'no-store', signal: controller.signal },
        );
        const body = (await response.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        if (!response.ok) {
          throw new Error(body.error?.message ?? '行业解决方案读取失败。');
        }
        const parsed = AdminOrganizationIndustryPacksResponseSchema.parse(body);
        if (parsed.organizationId !== organizationId.toLowerCase()) {
          throw new Error('返回的租户行业包范围不匹配，请刷新核对。');
        }
        if (controller.signal.aborted) return;
        setPacks(parsed.packs);
        setDrafts(
          Object.fromEntries(
            parsed.packs.map((pack) => [
              pack.packId,
              {
                enabled: pack.enabled,
                memoryTierMiB: pack.memoryTierMiB,
                reason: '',
              },
            ]),
          ),
        );
        setDirty(false);
        onDirty(false);
      } catch (cause) {
        if (!controller.signal.aborted) {
          if (!options?.preserveExisting) {
            setPacks([]);
          }
          setNotice('');
          setError(
            cause instanceof Error ? cause.message : '行业解决方案读取失败。',
          );
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [organizationId, onDirty],
  );

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      requestRef.current?.abort();
      onDirty(false);
      onBusy(false);
    };
  }, [load, onDirty, onBusy]);

  useEffect(() => {
    if (!dirty && !busyPackId) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty, busyPackId]);

  function updateDraft(packId: string, patch: Partial<PackDraft>) {
    setDrafts((previous) => {
      const current = previous[packId];
      if (!current) return previous;
      return {
        ...previous,
        [packId]: { ...current, ...patch },
      };
    });
    setNotice('');
    setDirty(true);
    onDirty(true);
  }

  async function savePack(pack: AdminOrganizationIndustryPack) {
    const draft = drafts[pack.packId];
    if (!draft || busyPackId) return;
    setBusyPackId(pack.packId);
    onBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(
        `/api/v1/admin/tenants/${encodeURIComponent(organizationId)}/industry-packs`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            packId: pack.packId,
            enabled: draft.enabled,
            memoryTierMiB: draft.memoryTierMiB,
            expectedRevision: pack.revision,
            reason: draft.reason.trim(),
          }),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        pack?: AdminOrganizationIndustryPack;
        changed?: boolean;
        error?: { message?: string };
      };
      if (!response.ok) {
        throw new Error(
          body.error?.message ?? '保存未确认，请刷新核对；不会自动重发修改。',
        );
      }
      if (!mountedRef.current) return;
      setNotice(
        body.changed
          ? `${pack.displayName}已${draft.enabled ? '开通并默认对全员生效' : '关闭并撤销全员入口'}，审计日志已记录。`
          : '行业包配置未发生变化。',
      );
      setDirty(false);
      onDirty(false);
      await load({ preserveExisting: true });
    } catch (cause) {
      if (mountedRef.current) {
        setError(
          cause instanceof Error ? cause.message : '保存未确认，请刷新核对。',
        );
      }
    } finally {
      if (mountedRef.current) {
        setBusyPackId(null);
      }
      onBusy(false);
    }
  }

  return (
    <section aria-label="行业解决方案">
      <div className={styles.selectors}>
        <h3>行业解决方案</h3>
        <button
          type="button"
          disabled={loading || !!busyPackId}
          onClick={() => void load()}
        >
          刷新行业包
        </button>
      </div>
      <p>
        按公司整包开通或关闭锁定版本的行业解决方案（当前管理：{tenantName}
        ）。开通后，公司内全部既有与新建 AI
        员工默认整包启用；员工可在前台能力中心按员工整包停用或恢复，不拆单条技能或软件环境。
      </p>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {loading ? <p role="status">正在读取行业解决方案…</p> : null}
      {packs.map((pack) => {
        const draft = drafts[pack.packId] ?? {
          enabled: pack.enabled,
          memoryTierMiB: pack.memoryTierMiB,
          reason: '',
        };
        const busy = busyPackId === pack.packId;
        const canSubmit = !busy && draft.reason.trim().length >= 5;
        return (
          <article key={pack.packId} aria-label={pack.displayName}>
            <h4>
              {pack.displayName}（<code>{pack.packId}</code> · v
              {pack.contentVersion}）
            </h4>
            <p>{pack.description}</p>
            <p>
              <strong>
                {pack.enabled
                  ? '状态：公司已开通 · 账号全员默认启用'
                  : '状态：未开通'}
              </strong>{' '}
              · 修订号：r{pack.revision}
            </p>
            <div className={styles.table}>
              <table>
                <tbody>
                  <tr>
                    <th>锁定发布摘要</th>
                    <td>
                      <code title={pack.releaseDigest}>
                        {shortDigest(pack.releaseDigest)}
                      </code>
                    </td>
                    <th>外接只读环境/数据盘</th>
                    <td>
                      {pack.volumeCount} 块已签收 ·{' '}
                      {VOLUME_HEALTH_LABELS[pack.volumeHealth]}
                    </td>
                  </tr>
                  <tr>
                    <th>启动内存档位</th>
                    <td>{pack.memoryTierMiB} MiB</td>
                    <th>员工启停汇总（opt-out）</th>
                    <td>
                      {pack.enabled
                        ? `启用 ${pack.employeeSummary.enabledEmployees} / ${pack.employeeSummary.totalEmployees} 位（单员工停用 ${pack.employeeSummary.optedOutEmployees} 位）`
                        : `公司未开通（当前共有 ${pack.employeeSummary.totalEmployees} 位员工）`}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <form
              className={styles.editor}
              onSubmit={(event) => {
                event.preventDefault();
                void savePack(pack);
              }}
              aria-label={`配置${pack.displayName}`}
            >
              <div className={styles.selectors}>
                <label>
                  <input
                    type="checkbox"
                    aria-label={`开通${pack.displayName}`}
                    checked={draft.enabled}
                    disabled={!!busyPackId}
                    onChange={(event) =>
                      updateDraft(pack.packId, {
                        enabled: event.target.checked,
                      })
                    }
                  />
                  公司开通整包（默认全员启用）
                </label>
                <label>
                  行业 VM 启动内存档位
                  <SelectField
                    aria-label={`${pack.displayName}启动内存档位`}
                    value={String(draft.memoryTierMiB)}
                    disabled={!!busyPackId}
                    onChange={(event) =>
                      updateDraft(pack.packId, {
                        memoryTierMiB: Number(
                          event.target.value,
                        ) as IndustryPackMemoryTierMiB,
                      })
                    }
                  >
                    {pack.supportedMemoryTiersMiB.map((tier) => (
                      <option key={tier} value={String(tier)}>
                        {tier} MiB
                        {tier === 4096
                          ? '（标准推荐）'
                          : tier === 8192
                            ? '（MLIP / 重载）'
                            : '（轻量）'}
                      </option>
                    ))}
                  </SelectField>
                </label>
              </div>
              <label>
                变更原因（必填，5–500 字，写入审计日志）
                <textarea
                  aria-label={`${pack.displayName}变更原因`}
                  minLength={5}
                  maxLength={500}
                  required
                  disabled={!!busyPackId}
                  value={draft.reason}
                  placeholder="例如：为材料研发租户开通材料科研行业包 1.0.0"
                  onChange={(event) =>
                    updateDraft(pack.packId, { reason: event.target.value })
                  }
                />
              </label>
              <div className={styles.selectors}>
                <button type="submit" disabled={!canSubmit}>
                  {busy ? '正在保存…' : '确认保存行业包配置'}
                </button>
              </div>
            </form>
          </article>
        );
      })}
    </section>
  );
}
