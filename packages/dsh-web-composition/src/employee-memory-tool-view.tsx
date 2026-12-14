import type { Context } from '@deepseek-ai/cordis';
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';

const memoryLabels = {
  mcp__allrice__memory_remember: '员工记忆',
  mcp__allrice__memory_read: '读取员工记忆',
} as const;

export function bindEmployeeMemoryToolViews(ctx: Context) {
  ctx.slots.inject('tool.call.toolview', () => {
    const remove = Object.entries(memoryLabels).map(([key, label]) =>
      ctx.slots.register(
        { name: 'tool.call.toolview', key },
        ({ inspect, phase, block }: ToolCallViewProps) =>
          inspect ? (
            <Button type="button" size="sm" variant="ghost" onClick={inspect}>
              {label}
            </Button>
          ) : (
            <Tag>
              {label}
              {phase === 'result' && block.isError ? ' · 未完成' : ''}
            </Tag>
          ),
      ),
    );
    return () => remove.forEach((dispose) => dispose());
  });
}
