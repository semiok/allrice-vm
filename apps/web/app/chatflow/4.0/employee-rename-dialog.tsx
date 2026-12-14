'use client';

import { useEffect, useRef, useState } from 'react';
import {
  EmployeeInstanceSchema,
  type EmployeeInstance,
} from '@allrice/contracts';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  StatusNotice,
} from '@allrice/ui/workbench';
import { Input } from '@deepseek-ai/dsh-client-ui-primitives';
import { readJson } from '../chatflow-utils';
import { beginEmployeePageWrite } from '../../../lib/d-entry/page-write-safety';
import type { Workspace } from '../chatflow-types';
import type { EmployeeSidebarManagement } from './employee-sidebar-management';

export function EmployeeRenameDialog({
  instanceId,
  workspace,
  management,
  onClose,
}: {
  instanceId: string;
  workspace: Workspace;
  management: EmployeeSidebarManagement;
  onClose: () => void;
}) {
  const { headers, lifetime, onAuthenticationRequired } = management;
  const [instance, setInstance] = useState<EmployeeInstance>();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const load = useRef<AbortSignal>(null);
  const pending = useRef(false);
  const request = useRef<{ name: string; id: string }>(null);
  const endpoint =
    '/api/v1/employee-instances/' + encodeURIComponent(instanceId);
  const initialName = workspace.employees.find(
    (row) => row.instanceId === instanceId,
  )?.currentVersion.manifest.name;
  function checked(raw: unknown) {
    const result = EmployeeInstanceSchema.parse(raw);
    if (
      result.id !== instanceId ||
      result.archivedAt ||
      result.organizationId !== workspace.organizationId ||
      result.workspaceId !== workspace.workspaceId ||
      result.ownerId !== workspace.viewerId
    )
      throw Error('无法读取当前员工。');
    return result;
  }
  useEffect(() => {
    const controller = new AbortController();
    const signal = lifetime
      ? AbortSignal.any([controller.signal, lifetime])
      : controller.signal;
    load.current = signal;
    void (async () => {
      try {
        const query = new URLSearchParams({
          workspaceId: workspace.workspaceId,
        });
        const reply = await fetch(endpoint + '?' + query, {
          headers,
          cache: 'no-store',
          signal,
        });
        const body = await readJson<{ instance: unknown }>(reply, {
          read: true,
          onAuthenticationRequired,
        });
        const row = checked(body.instance);
        if (!signal.aborted) {
          setInstance(row);
          setName((value) => value || row.profile.name || initialName || '');
        }
      } catch (cause) {
        if (!signal.aborted)
          setError(
            cause instanceof Error ? cause.message : '无法读取员工设置。',
          );
      }
    })();
    return () => controller.abort();
  }, [
    attempt,
    endpoint,
    lifetime,
    workspace.workspaceId,
    workspace.viewerId,
    workspace.organizationId,
  ]);

  async function rename() {
    const value = name.trim();
    const signal = load.current;
    if (pending.current || !instance || !value || !signal || signal.aborted)
      return;
    const id =
      request.current?.name === value
        ? request.current.id
        : crypto.randomUUID();
    request.current = { name: value, id };
    pending.current = true;
    setBusy(true);
    setError('');
    let finish: ReturnType<typeof beginEmployeePageWrite>;
    try {
      finish = beginEmployeePageWrite(document, id);
      const reply = await fetch(endpoint, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: workspace.workspaceId,
          expectedRevision: instance.revision,
          requestId: id,
          profile:
            instance.kind === 'custom'
              ? { ...instance.profile, name: value }
              : { name: value },
        }),
        signal,
      });
      finish?.(reply.ok ? 'recorded' : reply.status < 500);
      if (signal.aborted) return;
      if (reply.status === 409) {
        request.current = null;
        setInstance(undefined);
        setAttempt((current) => current + 1);
        throw Error('员工资料已更新。请核对名字后重新保存。');
      }
      const body = await readJson<{ instance: unknown }>(reply, {
        onAuthenticationRequired,
      });
      management.onEmployeeChanged(checked(body.instance));
      onClose();
    } catch (cause) {
      finish?.(false);
      if (!signal.aborted)
        setError(
          cause instanceof Error ? cause.message : '保存结果待确认，请重试。',
        );
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <Dialog
      open
      disablePointerDismissal={busy}
      onOpenChange={(open) => {
        if (!open && !pending.current) onClose();
      }}
    >
      <DialogContent size="confirm">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <DialogHeader>
            <DialogTitle>重命名</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <label>
              员工名字
              <Input
                value={name}
                required
                maxLength={120}
                disabled={busy || !instance}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {error && <StatusNotice tone="danger">{error}</StatusNotice>}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="outline"
              type="button"
              disabled={busy}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy || !instance || !name.trim()}>
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
