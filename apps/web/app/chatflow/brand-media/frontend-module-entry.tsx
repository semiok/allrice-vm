'use client';
import { WorkbenchToastNotice } from '../workbench-panel-alert';
import { useCallback, useEffect, useRef, useState, type Ref } from 'react';
import {
  Button,
  Checkbox,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaModule,
  brandMediaRelease,
  EmployeeModuleBindingSchema,
} from '@allrice/contracts';
import { z } from 'zod';
import { readBrandMediaResponse, mayBeScopeDenial } from './frontend-request';
import css from './frontend-module-entry.module.css';

export const brandMediaModuleEntrySchema = z.object({
  descriptor: z.object({ id: z.string(), displayName: z.string() }),
  binding: EmployeeModuleBindingSchema.nullable(),
  available: z.boolean(),
  enabled: z.boolean(),
});
const catalogSchema = z.object({
  modules: z.array(brandMediaModuleEntrySchema),
});

type BrandMediaClientScope = {
  workspaceId: string;
  instanceId: string;
  organizationId: string;
  ownerId: string;
  headers: Record<string, string>;
  panelThreadId?: string;
};

export function createBrandMediaModuleClient(
  scope: BrandMediaClientScope,
  request = async (url: string, options?: RequestInit) => {
    options?.signal?.throwIfAborted();
    const response = await fetch(url, {
      cache: 'no-store',
      ...options,
      headers: { ...scope.headers, 'Content-Type': 'application/json' },
    });
    const result = await readBrandMediaResponse(response);
    options?.signal?.throwIfAborted();
    return result;
  },
) {
  const employeeModules =
    '/api/v1/employee-instances/' +
    encodeURIComponent(scope.instanceId) +
    '/modules';
  const workspace = new URLSearchParams({ workspaceId: scope.workspaceId });
  const selectedThread =
    scope.panelThreadId &&
    new URLSearchParams({
      workspaceId: scope.workspaceId,
      threadId: scope.panelThreadId,
    });
  const panelModules =
    '/api/v1/d-entry/panels/' +
    encodeURIComponent(scope.instanceId) +
    '/modules';
  const panelBinding = panelModules + '?' + (selectedThread ?? workspace);
  const bindingBody = (requestId: string) => ({
    workspaceId: scope.workspaceId,
    instanceId: scope.instanceId,
    release: brandMediaRelease,
    requestId,
  });
  return {
    catalog: async (signal?: AbortSignal) =>
      catalogSchema.parse(
        await request(employeeModules + '?' + workspace, { signal }),
      ),
    add: (requestId: string, signal?: AbortSignal) =>
      request(
        selectedThread ? panelModules + '?' + selectedThread : employeeModules,
        {
          signal,
          method: 'POST',
          body: JSON.stringify(bindingBody(requestId)),
        },
      ),
    addFromPanel: (requestId: string, signal: AbortSignal) =>
      request(panelBinding, {
        method: 'POST',
        signal,
        body: JSON.stringify(bindingBody(requestId)),
      }),
    setEnabled: (
      requestId: string,
      enabled: boolean,
      expectedRevision: number,
      signal: AbortSignal,
    ) =>
      request(panelBinding, {
        method: 'POST',
        signal,
        body: JSON.stringify({
          ...bindingBody(requestId),
          enabled,
          expectedRevision,
        }),
      }),
  };
}
type BrandMediaModuleClient = Pick<
  ReturnType<typeof createBrandMediaModuleClient>,
  'catalog' | 'add'
>;

type PluginDirectory = { key: string; enabled: boolean } & (
  | { status: 'loading' }
  | { status: 'ready'; available: boolean }
  | { status: 'error'; message: string }
);
export function useBrandMediaModuleEntry<Client extends BrandMediaModuleClient>(
  key: string,
  client: Client | null,
  lifetime?: AbortSignal,
  onAdded?: () => void,
) {
  const [directory, setDirectory] = useState<PluginDirectory | null>(null);
  const [picker, setPicker] = useState(false),
    [checked, setChecked] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const current = useRef(key);
  current.current = key;
  const pending = useRef<{ key: string; requestId: string } | null>(null);
  const directoryRead = useRef(0);
  const visit = useRef<AbortSignal>(undefined);
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      if (!client || signal?.aborted) return false;
      const version = ++directoryRead.current;
      const latest = () =>
        current.current === key &&
        directoryRead.current === version &&
        !signal?.aborted;
      setDirectory((old) => ({
        key,
        enabled: old?.key === key && old.enabled,
        status: 'loading',
      }));
      try {
        const result = await client.catalog(signal);
        if (!latest()) return false;
        const entry = result.modules.find(
          (module) => module.descriptor.id === brandMediaModule.id,
        );
        setDirectory({
          key,
          enabled: !!entry?.enabled,
          status: 'ready',
          available: !!entry?.available,
        });
        return true;
      } catch (cause) {
        if (latest())
          setDirectory((old) => ({
            key,
            enabled: old?.key === key && old.enabled,
            status: 'error',
            message:
              cause instanceof Error
                ? cause.message
                : '暂时无法读取插件，请重试。',
          }));
        return false;
      }
    },
    [client, key],
  );
  useEffect(() => {
    const controller = new AbortController();
    visit.current = lifetime
      ? AbortSignal.any([lifetime, controller.signal])
      : controller.signal;
    setPicker(false);
    setBusy(false);
    pending.current = null;
    setChecked(false);
    setError('');
    void reload(visit.current);
    return () => controller.abort();
  }, [reload, key, lifetime]);
  const openPicker = () => {
    setPicker(true);
    setChecked(false);
    setError('');
    void reload(visit.current);
  };
  const projection = directory?.key === key ? directory : null;
  const available = projection?.status === 'ready' && projection.available;
  const add = async () => {
    const signal = visit.current;
    if (!client || busy || !checked || !available || signal?.aborted) return;
    const capturedKey = key;
    const request =
      pending.current?.key === key
        ? pending.current
        : { key, requestId: crypto.randomUUID() };
    pending.current = request;
    const ownsRequest = () =>
      !signal?.aborted &&
      current.current === capturedKey &&
      pending.current === request;
    setBusy(true);
    setError('');
    try {
      await client.add(request.requestId, signal);
      if (!ownsRequest()) return;
      if (onAdded) {
        onAdded();
        return;
      }
      if (!(await reload(signal)) || !ownsRequest()) return;
      setBusy(false);
      pending.current = null;
      setPicker(false);
    } catch (cause) {
      if (!ownsRequest()) return;
      setError(cause instanceof Error ? cause.message : '添加失败');
      if (mayBeScopeDenial(cause)) {
        setChecked(false);
        await reload(signal);
        if (ownsRequest()) {
          pending.current = null;
          setBusy(false);
        }
      }
    } finally {
      if (ownsRequest()) setBusy(false);
    }
  };
  return {
    client,
    picker,
    setPicker,
    openPicker,
    checked,
    setChecked,
    busy,
    error: projection?.status === 'error' ? projection.message : error,
    add,
    enabled: !!projection?.enabled,
    directoryStatus: projection?.status ?? 'loading',
    available,
  };
}
export function BrandMediaPluginPicker({
  controller,
  employeeName,
  pickerRef,
}: {
  controller: Pick<
    ReturnType<typeof useBrandMediaModuleEntry>,
    | 'setPicker'
    | 'directoryStatus'
    | 'available'
    | 'checked'
    | 'setChecked'
    | 'busy'
    | 'error'
    | 'add'
  >;
  employeeName: string;
  pickerRef?: Ref<HTMLElement>;
}) {
  return (
    <section ref={pickerRef} className={css.picker} aria-label="选择插件">
      <header className={css.header}>
        <Button
          aria-label="返回插件列表"
          data-modal-autofocus
          disabled={controller.busy}
          onClick={() => controller.setPicker(false)}
        >
          ←
        </Button>
        <h3>添加插件</h3>
      </header>
      <p>选择插件，添加给 {employeeName}。</p>
      {controller.directoryStatus === 'loading' ? (
        <WorkbenchToastNotice aria-busy="true">
          <TextShimmer active>正在读取…</TextShimmer>
        </WorkbenchToastNotice>
      ) : controller.available ? (
        <div className={css.selectionCard}>
          <Checkbox
            checked={controller.checked}
            onChange={controller.setChecked}
            label="品牌自媒体"
            disabled={controller.busy}
          />
          <p>想选题、写文章、安排发布计划</p>
        </div>
      ) : controller.directoryStatus === 'ready' ? (
        <>
          <h4>暂无可添加的插件</h4>
          <p>有可用插件时，会显示在这里。</p>
        </>
      ) : null}
      {controller.error && (
        <WorkbenchToastNotice tone="danger">
          {controller.error}
        </WorkbenchToastNotice>
      )}
      <footer className={css.pickerFooter}>
        <Button
          disabled={controller.busy}
          onClick={() => controller.setPicker(false)}
        >
          取消
        </Button>
        <Button
          variant="primary"
          disabled={
            !controller.available || !controller.checked || controller.busy
          }
          onClick={() => void controller.add()}
        >
          添加
        </Button>
      </footer>
    </section>
  );
}
