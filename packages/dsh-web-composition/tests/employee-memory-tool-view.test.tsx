import type { Context } from '@deepseek-ai/cordis';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import { nativeMemoryUnknownText } from '@allrice/contracts';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { bindEmployeeMemoryToolViews } from '../src/employee-memory-tool-view';

function toolViews() {
  const views = new Map<string, (props: ToolCallViewProps) => ReactNode>();
  bindEmployeeMemoryToolViews({
    slots: {
      inject(_name: string, register: () => void) {
        register();
      },
      register(
        { key }: { key: string },
        view: (props: ToolCallViewProps) => ReactNode,
      ) {
        views.set(key, view);
        return () => views.delete(key);
      },
    },
  } as unknown as Context);
  return views;
}

const write = 'mcp__allrice__memory_remember';
const read = 'mcp__allrice__memory_read';
const received = nativeMemoryUnknownText + '.';

describe('employee memory tool results', () => {
  it.each([
    [write, 'TOOL_INPUT_INVALID', '本次未写入', '员工记忆 · 参数有误'],
    [
      read,
      'MEMORY_CONTEXT_ORDINAL_OUTSIDE_INDEX',
      '无效编号',
      '读取员工记忆 · 参数有误',
    ],
    [write, 'MEMORY_SOURCE_DENIED', '内部来源证据', '员工记忆 · 来源未通过'],
    [write, 'MEMORY_CONFLICT', '内部修订号', '员工记忆 · 记忆已变化'],
    [
      read,
      'MEMORY_TARGET_INVALIDATED',
      '内部索引号',
      '读取员工记忆 · 记忆已变化',
    ],
    [write, 'OTHER_FAILURE', '内部异常', '员工记忆 · 执行失败'],
    [write, null, received, '员工记忆 · 结果待核对'],
    [
      write,
      null,
      received +
        ' Keep the original operation with reference 00000000-0000-8000-8000-000000000001.',
      '员工记忆 · 结果待核对',
    ],
    [write, null, '{"status":"applied"}', '员工记忆'],
    [read, null, received, '读取员工记忆'],
  ] as const)(
    'classifies %s with code %s and result %s',
    (key, code, text, label) => {
      const view = toolViews().get(key)!;
      const props = {
        phase: 'result',
        block: {
          content: [{ type: 'text', text }],
          isError: code !== null,
          error: code ? { name: 'ToolError', code } : undefined,
        },
      } as ToolCallViewProps;

      const tag = renderToStaticMarkup(view(props));
      const inspect = renderToStaticMarkup(
        view({ ...props, inspect: vi.fn() }),
      );
      expect(tag).toContain('>' + label + '<');
      expect(inspect).toContain('>' + label + '<');
      expect(inspect).toContain('<button');
      expect(tag).not.toContain(text);
      expect(inspect).not.toContain(text);
    },
  );
});
