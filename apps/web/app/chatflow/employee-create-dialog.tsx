'use client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  accountDisabledLoginId,
  retireAccountDisabledLogin,
} from '../../lib/d-entry/auth-revocation-boundary';
import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import {
  EmployeeInstanceSchema,
  withheldWriteReceiptHeader,
  type EmployeeInstance,
} from '@allrice/contracts';
import type { Workspace } from './chatflow-types';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import createCss from './employee-create.module.css';
import {
  EmployeeProfileForm,
  defaultEmployeeProfileFormValues,
  createEmployeeProfile,
  type EmployeeProfileFormValues,
} from './employee-profile-form';
import { readJson } from './chatflow-utils';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
import { requestFailureMessage } from '../../lib/chatflow/request-failure';

async function personalEmployeeCapacityMessage(response: Response) {
  if (response.status !== 409) return;
  const body: { error?: { code?: unknown; message?: unknown } } | null =
    await response
      .clone()
      .json()
      .catch(() => null);
  if (body?.error?.code !== 'QUOTA_EXCEEDED') return;
  const message = body.error.message;
  // r1-exempt(own-text): 只显示系统容量门卫随 409 QUOTA_EXCEEDED 返回的名额数。
  const limit =
    typeof message === 'string'
      ? /^每人最多 ([1-9][0-9]*) 个员工$/.exec(message)?.[1]
      : undefined;
  if (limit)
    return `员工名额已满，最多可以有 ${limit} 个员工。可以关闭此窗口，继续使用已有员工。`;
  // r1-exempt(own-text): 只显示系统容量门卫随 409 QUOTA_EXCEEDED 返回的固定停机提示。
  if (message === '当前工作台还没确认停机，停机后可以创建更多员工。')
    return message;
  return '暂时无法创建更多员工。可以关闭此窗口，继续使用已有员工。';
}

type EmployeeCreateDialogProps = {
  onClose: () => void;
  onAuthenticationRequired?: () => void;
  onCreated: (instance: EmployeeInstance) => void;
  headers: Record<string, string>;
} & (
  | { workspace: Workspace; personal?: false }
  | {
      workspace: {
        workspaceId: string;
        organizationId: string;
        viewerId: string;
      };
      personal: true;
    }
);

export function EmployeeCreateDialog({
  workspace,
  onClose,
  onCreated,
  headers,
  personal,
  onAuthenticationRequired,
}: EmployeeCreateDialogProps) {
  const assignmentId = personal
    ? undefined
    : (
        workspace.employees.find((employee) => employee.isDefault) ??
        workspace.employees[0]
      )?.id;
  const canCreate = personal === true || Boolean(assignmentId);
  const opener = useRef<HTMLElement>(null);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<{ payload: string; id: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => {
    // Capture the trigger before the portaled form focuses its name field.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body)
      opener.current = focused;
  }, []);
  useLayoutEffect(() => {
    if (!busy) return;
    const workbench = document.querySelector<HTMLElement>('[data-slot="root"]');
    if (!workbench) return;
    const wasInert = workbench.inert;
    workbench.inert = true;
    return () => {
      workbench.inert = wasInert;
    };
  }, [busy]);
  async function createEmployee(values: EmployeeProfileFormValues) {
    if (active.current || !canCreate || !values.name.trim()) return;
    const input = {
      workspaceId: workspace.workspaceId,
      ...(personal
        ? { expectedOwnerId: workspace.viewerId }
        : { assignmentId }),
      profile: createEmployeeProfile(values),
    };
    const payload = JSON.stringify(input);
    if (request.current?.payload !== payload)
      request.current = { payload, id: crypto.randomUUID() };
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed = false;
    let created = false;
    try {
      settle = beginEmployeePageWrite(document);
      const response = await fetch('/api/v1/employee-instances', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          ...input,
          requestId: request.current.id,
        }),
      });
      if (response.headers.get(withheldWriteReceiptHeader) === '1') {
        // The create transaction committed. Rediscover the persisted employee
        // in a fresh document before another create can be submitted.
        confirmed = true;
        const frozen = accountDisabledLoginId(response);
        if (!frozen || !(await retireAccountDisabledLogin(frozen)))
          window.location.reload();
        return;
      }
      confirmed = response.status >= 400 && response.status < 500;
      if (personal) {
        if (response.status === 401 && window !== window.parent) {
          // A login document inside the native frame cannot acknowledge its close.
          if (!controller.signal.aborted)
            setError(requestFailureMessage({ status: 401 }));
          return;
        }
        const capacity = await personalEmployeeCapacityMessage(response);
        if (capacity) {
          if (!controller.signal.aborted) setError(capacity);
          return;
        }
      }
      const result = await readJson<{ instance: EmployeeInstance }>(response, {
        onAuthenticationRequired,
      });
      if (controller.signal.aborted) return;
      const instance = EmployeeInstanceSchema.parse(result.instance);
      if (
        personal &&
        (instance.organizationId !== workspace.organizationId ||
          instance.workspaceId !== workspace.workspaceId ||
          instance.ownerId !== workspace.viewerId ||
          instance.kind !== 'custom')
      )
        throw new Error('创建未完成，请重试。');
      confirmed = true;
      onCreated(instance);
      created = true;
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error ? cause.message : '创建未完成，请重试。',
        );
    } finally {
      settle?.(confirmed);
      if (!created && !controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  const close = () => {
    if (!active.current) onClose();
  };
  const popup = useEmployeeDialogLayer(close);
  return (
    <>
      <Dialog
        open
        disablePointerDismissal={busy}
        onOpenChange={(open, event) => {
          if (open) return;
          if (active.current || ignoreEscape(event.reason, event.event))
            event.cancel();
          else close();
        }}
      >
        <DialogContent
          ref={popup}
          aria-modal="true"
          initialFocus={false}
          finalFocus={() => {
            if (active.current) return false;
            return opener.current?.isConnected ? opener.current : null;
          }}
        >
          <DialogHeader className={createCss.header}>
            <div>
              <DialogTitle>创建 AI 员工</DialogTitle>
              <DialogDescription>
                员工由人设、技能、工作场景、插件、记忆五部分组成
              </DialogDescription>
            </div>
            <IconButton aria-label="关闭" disabled={busy} onClick={close}>
              <IconCloseOutlineRegular size={16} />
            </IconButton>
          </DialogHeader>
          <EmployeeProfileForm
            mode="create"
            focusNameOnMount
            initialValue={defaultEmployeeProfileFormValues}
            busy={busy}
            disabled={!canCreate}
            namePlaceholder={personal ? '例如：文案专家、财务专员' : undefined}
            error={error}
            onSubmit={createEmployee}
            onCancel={close}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
