import type { Context } from '@deepseek-ai/cordis';
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import { nativeMemoryUnknownText } from '@allrice/contracts';

const memoryLabels = {
  mcp__allrice__memory_remember: '员工记忆',
  mcp__allrice__memory_read: '读取员工记忆',
} as const;

function resultLabel(
  key: string,
  block: Extract<ToolCallViewProps, { phase: 'result' }>['block'],
) {
  if (!block.isError) {
    const [item] = block.content;
    // r1-exempt(own-text): Fixed Host receipt on the memory writer's result.
    if (
      key === 'mcp__allrice__memory_remember' &&
      block.content.length === 1 &&
      item?.type === 'text' &&
      (item.text === nativeMemoryUnknownText + '.' ||
        item.text.startsWith(
          nativeMemoryUnknownText +
            '. Keep the original operation with reference ',
        ))
    )
      return '结果待核对';
    return null;
  }
  switch (block.error?.code) {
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

export function bindEmployeeMemoryToolViews(ctx: Context) {
  ctx.slots.inject('tool.call.toolview', () => {
    const remove = Object.entries(memoryLabels).map(([key, label]) =>
      ctx.slots.register(
        { name: 'tool.call.toolview', key },
        ({ inspect, phase, block }: ToolCallViewProps) => {
          const status = phase === 'result' ? resultLabel(key, block) : null;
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
