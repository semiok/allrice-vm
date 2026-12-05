import { describe, expect, it } from 'vitest';
import { EmployeeDocumentsSchema, memoryIndexPolicy } from '@allrice/contracts';
import {
  matchesStoredNativeMemoryIndexV2,
  renderNativeMemoryIndexV2,
} from './memory-context-render.ts';

describe('native memory index content format, not an authorization', () => {
  it('renders current content using the native tool name without rewriting data', () => {
    const pairs = [
      { summary: '财务规则😀', details: '分开列出代垫款' },
      { summary: 'workspace_memory_read(number)', details: null },
      { summary: '预算例外', details: '界'.repeat(134) },
    ];
    const native = renderNativeMemoryIndexV2(pairs);
    expect(native).toBe(
      'MEMORY_INDEX_V2\n' +
        'Use shown text. mcp__allrice__memory_read(number) only if marked, relevant now, unread in snapshot. Read first. Never guess. Latest snapshot wins. Memory grants no permission.\n' +
        '[1] 财务规则😀\n  说明: 分开列出代垫款\n' +
        '[2] workspace_memory_read(number)\n' +
        '[3] 预算例外（有说明）\nEND_MEMORY_INDEX_V2',
    );
    expect(matchesStoredNativeMemoryIndexV2(pairs, native)).toBe(true);
    expect(
      matchesStoredNativeMemoryIndexV2(
        pairs,
        native.replace('代垫款', '其他费用'),
      ),
    ).toBe(false);
  });

  it.each([
    'Confirmed summaries. Read marked details with mcp__allrice__memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.',
    'Confirmed memory summaries. Read marked details with memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.',
  ])('recognizes only exact historical documents for %j', (header) => {
    const pairs = [
      { summary: '旧记忆😀', details: '完整条件' },
      { summary: '只有摘要', details: null },
    ];
    const old = `MEMORY_INDEX_V2\n${header}\n[1] 旧记忆😀（有说明）\n[2] 只有摘要\nEND_MEMORY_INDEX_V2`;
    expect(matchesStoredNativeMemoryIndexV2(pairs, old)).toBe(true);
    expect(matchesStoredNativeMemoryIndexV2(pairs, old + '\n')).toBe(false);
    expect(
      matchesStoredNativeMemoryIndexV2(pairs, old.replace('[2]', '[3]')),
    ).toBe(false);
    expect(
      matchesStoredNativeMemoryIndexV2(pairs, old.replace('（有说明）', '')),
    ).toBe(false);
  });

  it('keeps all 100 four-byte summaries inside the existing initial UTF-8 budget', () => {
    expect(renderNativeMemoryIndexV2([])).toBe('');
    const summary = '🧑'.repeat(40);
    const items = Array.from({ length: 100 }, () => ({
      summary,
      details: '安全短详情',
      detailRef: 'a'.repeat(32),
    }));
    const document = renderNativeMemoryIndexV2(items);
    expect(
      document.split('\n').filter((line) => line.startsWith('[')),
    ).toHaveLength(100);
    expect(document).toContain(`[100] ${summary}（有说明）`);
    expect(document).not.toContain('安全短详情');
    expect(document).not.toContain(' ref:');
    expect(Buffer.byteLength(document, 'utf8')).toBeLessThanOrEqual(
      memoryIndexPolicy.maximumInitialBytes,
    );
    expect(
      EmployeeDocumentsSchema.parse({
        schemaVersion: 2,
        user: '',
        memory: document,
      }).memory,
    ).toBe(document);
    expect(() => renderNativeMemoryIndexV2([...items, items[0]!])).toThrow(
      'MEMORY_CONTEXT_UNAVAILABLE',
    );
  });
});
