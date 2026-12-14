'use client';

import { StatusNotice } from './workbench-panel-alert';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  IconChevronRightOutlineRegular,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  BridgeDevice,
  BridgeSettings,
  BridgeEnvironment,
} from '@allrice/contracts';
import styles from './sidebar-settings.module.css';
import { BrowserLoginSettings } from './browser-login-settings';
import {
  bridgeDeviceName,
  intelBridgeNotice,
  isIntelBridge,
  projectBridgeView,
} from './bridge-view';
import {
  responseError,
  userFacingMessage,
} from '../../lib/chatflow/user-facing-error';
import type { useBridge } from './use-bridge';

type Computer = {
  device: BridgeDevice;
  settings: BridgeSettings;
  environment: BridgeEnvironment | null;
  revision: number;
  pending: boolean;
  supported: boolean;
};
const choices = [
  {
    key: 'localCommand',
    title: '本地沙箱命令',
    description: '在独立环境运行代码和处理数据。',
    state: 'sandbox',
  },
  {
    key: 'localBrowser',
    title: '本地独立浏览器',
    description: '使用专用浏览器访问网页，不影响日常浏览器。',
    state: 'browser',
  },
  {
    key: 'development',
    title: '受控开发协作',
    description:
      '在隔离副本里修改和测试项目，需要先开启本地沙箱命令并授权文件夹。',
    state: 'development',
  },
] as const;
async function read<T>(response: Response): Promise<T> {
  const value: unknown = await response.json();
  if (!response.ok) throw responseError(response.status, value);
  return value as T;
}
const unreadable = '暂时读不到电脑设置，请稍后刷新。';
export function ComputerSettings({
  workspaceId,
  active,
  onBridge,
  bridge,
  capabilities,
  onCapabilitiesChange,
}: {
  workspaceId: string;
  active: boolean;
  onBridge: () => void;
  bridge: ReturnType<typeof useBridge>;
  capabilities?: ReactNode;
  onCapabilitiesChange?: () => void;
}) {
  const [computers, setComputers] = useState<Computer[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const generation = useRef(0);
  const lastCapabilities = useRef<string | null>(null);
  const capabilitiesChanged = useRef(onCapabilitiesChange);
  capabilitiesChanged.current = onCapabilitiesChange;
  const { loadBridgeDevices } = bridge;
  const view = projectBridgeView(
    bridge.bridgeDevices,
    bridge.bridgeStatusKnown,
  );
  useEffect(() => {
    if (active) void loadBridgeDevices(false, true);
  }, [active, loadBridgeDevices]);
  useEffect(() => {
    if (!computers) return;
    const snapshot = JSON.stringify(
      computers.map((computer) => ({
        id: computer.device.id,
        status: computer.device.status,
        settings: computer.settings,
        environment: computer.environment,
        revision: computer.revision,
        pending: computer.pending,
        supported: computer.supported,
      })),
    );
    if (
      lastCapabilities.current !== null &&
      lastCapabilities.current !== snapshot
    )
      capabilitiesChanged.current?.();
    lastCapabilities.current = snapshot;
  }, [computers]);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const current = ++generation.current;
      const { devices } = await read<{ devices: BridgeDevice[] }>(
        await fetch(`/api/v1/bridge/devices?workspaceId=${workspaceId}`, {
          cache: 'no-store',
          signal,
        }),
      );
      const next = await Promise.all(
        devices.map(async (device) =>
          read<Computer>(
            await fetch(
              `/api/v1/bridge/devices/${device.id}/settings?workspaceId=${workspaceId}`,
              { cache: 'no-store', signal },
            ),
          ),
        ),
      );
      if (!signal?.aborted && current === generation.current) {
        setComputers(next);
        setError('');
      }
    },
    [workspaceId],
  );
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refresh(controller.signal).catch((e) => {
      if (!controller.signal.aborted)
        setError(userFacingMessage(e, unreadable));
    });
    return () => controller.abort();
  }, [active, refresh]);
  useEffect(() => {
    if (
      !active ||
      busy !== null ||
      !computers?.some(
        (c) =>
          c.pending ||
          choices.some(
            (choice) => c.environment?.[choice.state] === 'preparing',
          ),
      )
    )
      return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void refresh(controller.signal).catch((e) => {
        if (!controller.signal.aborted)
          setError(userFacingMessage(e, unreadable));
      });
    }, 1500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, busy, computers, refresh]);
  async function toggle(
    computer: Computer,
    capability: keyof BridgeSettings,
    enabled: boolean,
  ) {
    if (busy) return;
    ++generation.current;
    setBusy(computer.device.id);
    setError('');
    try {
      const next = await read<Computer>(
        await fetch(
          `/api/v1/bridge/devices/${computer.device.id}/settings?workspaceId=${workspaceId}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ capability, enabled }),
          },
        ),
      );
      setComputers(
        (old) =>
          old?.map((c) => (c.device.id === next.device.id ? next : c)) ?? [
            next,
          ],
      );
    } catch (cause) {
      setError(userFacingMessage(cause, '设置结果待确认，请刷新查看。'));
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className={styles.computerPage} data-computer-settings>
      <p className={styles.computerIntro}>
        连接电脑，管理授权文件夹和本地能力。
      </p>
      <button
        data-computer-control
        data-computer-management-entry
        type="button"
        className={styles.computerManagementEntry}
        onClick={onBridge}
        aria-label="连接与管理电脑"
      >
        <span className={styles.computerManagementCopy}>
          <span>连接与管理电脑</span>
          <small>设备、授权文件夹和安装更新</small>
        </span>
        <span className={styles.computerStatuses} aria-live="polite">
          <span>
            <span>电脑</span>
            <span data-ready={view.bridgeConnectionState === 'online'}>
              {view.bridgeConnectionState === 'unknown'
                ? '待确认'
                : view.bridgeConnectionState === 'online'
                  ? '已连接'
                  : '未连接'}
            </span>
          </span>
          <span>
            <span>文件夹</span>
            <span data-ready={view.localWorkspaceOnline === true}>
              {view.bridgeConnectionState === 'unknown'
                ? '待确认'
                : view.localWorkspaceOnline
                  ? '已连接'
                  : '未连接'}
            </span>
          </span>
        </span>
        <IconChevronRightOutlineRegular size={16} />
      </button>
      {error && <StatusNotice tone="danger">{error}</StatusNotice>}
      {!computers && !error && <StatusNotice>正在读取电脑状态…</StatusNotice>}
      {computers?.length === 0 && (
        <p className={styles.preferenceRow}>
          还没有连接电脑。安装 AllRice
          助手并完成配对后，可以在这里管理电脑上的能力。
        </p>
      )}
      {computers?.map((computer) => (
        <section
          key={computer.device.id}
          className={styles.computerPermissions}
          aria-label={bridgeDeviceName(computer.device.name)}
        >
          <h3>
            {computers.length > 1
              ? bridgeDeviceName(computer.device.name)
              : '员工使用权限'}
          </h3>
          {computer.pending && (
            <StatusNotice>
              {computer.device.status === 'online'
                ? '正在同步到电脑…'
                : '设置已保存，电脑上线后自动同步。'}
            </StatusNotice>
          )}
          {!computer.supported && (
            <p>
              {isIntelBridge(computer.device)
                ? `${intelBridgeNotice}这台电脑的版本不支持这些开关。`
                : '请更新 AllRice 助手后使用这些开关。'}
            </p>
          )}
          {!computer.pending && computer.environment?.paused && (
            <p>AllRice 助手已暂停，请在电脑上的 AllRice 助手里恢复。</p>
          )}
          {choices.map((choice) => {
            const state = computer.environment?.[choice.state];
            const status =
              !computer.settings[choice.key] || computer.pending
                ? null
                : computer.device.status !== 'online'
                  ? '电脑未连接'
                  : computer.environment?.paused
                    ? 'AllRice 助手已暂停'
                    : choice.key === 'development' &&
                        !computer.settings.localCommand
                      ? '需要开启本地沙箱命令'
                      : state === 'preparing'
                        ? '正在准备'
                        : state === 'unavailable'
                          ? '环境尚未就绪'
                          : null;
            return (
              <div key={choice.key} className={styles.capabilitySetting}>
                <div>
                  <strong>{choice.title}</strong>
                  <p>{choice.description}</p>
                  {status && <small role="status">{status}</small>}
                </div>
                <Switch
                  label={choice.title}
                  checked={computer.settings[choice.key]}
                  disabled={busy !== null || !computer.supported}
                  onChange={(enabled) =>
                    void toggle(computer, choice.key, enabled)
                  }
                />
              </div>
            );
          })}
        </section>
      ))}
      <div className={styles.computerCapabilities}>{capabilities}</div>
      {computers?.map((computer) => (
        <div key={computer.device.id}>
          {computers.length > 1 && (
            <h3 className={styles.browserDeviceHeading}>
              {bridgeDeviceName(computer.device.name)}的浏览器登录
            </h3>
          )}
          {computer.environment?.browserDefaultsVersion === 1 ? (
            <BrowserLoginSettings
              workspaceId={workspaceId}
              deviceId={computer.device.id}
              active={active}
            />
          ) : isIntelBridge(computer.device) ? (
            <p>{intelBridgeNotice}</p>
          ) : (
            <p>更新 AllRice 助手后，浏览器会默认保留登录状态。</p>
          )}
        </div>
      ))}
    </div>
  );
}
