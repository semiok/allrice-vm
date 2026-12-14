import { describe, expect, it } from 'vitest';
import { vocationalDirectoryFacets } from '../src/employee-vocational-category-sidebar';

describe('vocational directory facets', () => {
  const builtIn = { category: '文档办公', installed: true };
  const personal = { category: '研究与证据', installed: true };
  const available = { category: '文档办公', installed: false };
  const entries = [builtIn, personal, available];

  it('separates all skills from installed and personal skills before the categories', () => {
    expect(
      vocationalDirectoryFacets(
        entries,
        '全部',
        (item) => item.installed,
        (item) => item.category,
        [personal],
      ),
    ).toEqual([
      { id: 'installed', label: '已安装', entries: [builtIn, personal] },
      { id: 'mine', label: '我的添加', entries: [personal] },
      { id: 'all', label: '全部', entries, startsGroup: true },
      {
        id: 'category:文档办公',
        label: '文档办公',
        entries: [builtIn, available],
      },
      { id: 'category:研究与证据', label: '研究与证据', entries: [personal] },
    ]);
  });

  it('keeps unavailable and unconfirmed plugins in all without counting them as installed', () => {
    const unavailable = { category: '对话能力', installed: false };
    const unknown = { category: '工作台面板', installed: undefined };
    const plugins = [unknown, unavailable];
    expect(
      vocationalDirectoryFacets(
        plugins,
        '全部插件',
        (item) => item.installed === true,
        (item) => item.category,
      ),
    ).toEqual([
      { id: 'installed', label: '已安装', entries: [] },
      { id: 'all', label: '全部插件', entries: plugins, startsGroup: true },
      { id: 'category:工作台面板', label: '工作台面板', entries: [unknown] },
      { id: 'category:对话能力', label: '对话能力', entries: [unavailable] },
    ]);
  });
});
