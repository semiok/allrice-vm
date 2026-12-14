import type { Context } from '@deepseek-ai/cordis';
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import { nativeMemoryUnknownText, UuidSchema } from '@allrice/contracts';
import { useEffect, useRef, useState } from 'react';

const memoryLabels = {
  mcp__allrice__memory_remember: '员工记忆',
  mcp__allrice__memory_read: '读取员工记忆',
} as const;
type ToolResult = Extract<ToolCallViewProps, { phase: 'result' }>['block'];
type CheckReceipt = (
  sessionId: string,
  reference: string,
  signal: AbortSignal,
) => Promise<'unknown' | 'no_change' | 'applied' | 'changed'>;
const receiptPrefix =
  nativeMemoryUnknownText + '. Keep the original operation with reference ';

function pendingReceipt(block: ToolResult) {
  const [item] = block.content;
  if (block.isError || block.content.length !== 1 || item?.type !== 'text')
    return;
  // r1-exempt(own-text): Decode the technical receipt emitted by the Host.
  if (item.text.startsWith(receiptPrefix) && item.text.endsWith('.')) {
    const reference = UuidSchema.safeParse(
      item.text.slice(receiptPrefix.length, -1),
    );
    if (reference.success) return { reference: reference.data };
  }
  if (item.text === nativeMemoryUnknownText + '.') return {};
}

function errorLabel(code: string | undefined) {
  switch (code) {
    case 'TOOL_INPUT_INVALID':
    case 'MEMORY_CONTEXT_ORDINAL_OUTSIDE_INDEX':
      return '参数有误';
    case 'MEMORY_SOURCE_DENIED':
      return '来源未通过';
    case 'MEMORY_CONFLICT':
    case 'MEMORY_TARGET_INVALIDATED':
    case 'MEMORY_CONTEXT_UNAVAILABLE':
      return '记忆已变化';
    default:
      return '执行失败';
  }
}

function ReceiptButton({
  label,
  check,
  inspect,
  reference,
  sessionId,
}: {
  label: string;
  check: CheckReceipt;
  inspect?: () => void;
  reference: string;
  sessionId: string;
}) {
  const [status, setStatus] =
    useState<Awaited<ReturnType<CheckReceipt>>>('unknown');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function run() {
    if (request.current) return;
    if (status !== 'unknown') {
      inspect?.();
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const outcome = await check(sessionId, reference, controller.signal);
      if (!controller.signal.aborted) setStatus(outcome);
    } catch {
      // The original outcome is still unconfirmed. A lookup never replays it.
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const labels = {
    unknown: '结果待核对',
    applied: '已执行',
    changed: '记忆已变化',
    no_change: '未修改记忆',
  };
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={() => void run()}
      disabled={busy || (status !== 'unknown' && !inspect)}
    >
      <span aria-live="polite">
        {label} · {labels[status]}
      </span>
    </Button>
  );
}

export function bindEmployeeMemoryToolViews(
  ctx: Context,
  check?: CheckReceipt,
) {
  ctx.slots.inject('tool.call.toolview', () => {
    const remove = Object.entries(memoryLabels).map(([key, label]) =>
      ctx.slots.register(
        { name: 'tool.call.toolview', key },
        ({ inspect, phase, block, sessionId }: ToolCallViewProps) => {
          const pending =
            phase === 'result' && key === 'mcp__allrice__memory_remember'
              ? pendingReceipt(block)
              : undefined;
          if (check && pending?.reference && sessionId)
            return (
              <ReceiptButton
                key={sessionId + '/' + pending.reference}
                check={check}
                inspect={inspect}
                label={label}
                sessionId={sessionId}
                reference={pending.reference}
              />
            );
          const status = pending
            ? '结果待核对'
            : phase === 'result' && block.isError
              ? errorLabel(block.error?.code)
              : null;
          const title = status ? `${label} · ${status}` : label;
          return inspect ? (
            <Button type="button" size="sm" variant="ghost" onClick={inspect}>
              {title}
            </Button>
          ) : (
            <Tag>{title}</Tag>
          );
        },
      ),
    );
    return () => remove.forEach((dispose) => dispose());
  });
}
