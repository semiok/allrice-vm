import { describe, expect, it } from 'vitest';
import {
  displaySearchCitations,
  isToolResultExport,
  isToolResultFile,
  searchResultDocument,
} from './document-reader-model';

describe('document reader data', () => {
  it('drops provider controls from prose without removing links, code or math', () => {
    const marker = '\uE200cite\uE202turn0search0\uE202turn0view1\uE201';
    const literal = [
      '`' + marker + '`',
      '```text\n' + marker + '\n```',
      '$x+' + marker + '$',
      '\\(' + marker + '\\)',
      '\uE200other\uE202data\uE201',
    ].join('\n\n');
    const prose = '根据报告' + marker + ' [来源](https://example.com/report)';
    expect(displaySearchCitations(prose + '\n\n' + literal)).toBe(
      '根据报告 [来源](https://example.com/report)\n\n' + literal,
    );
    for (let length = 1; length <= marker.length; length++)
      expect(
        displaySearchCitations('根据报告' + marker.slice(0, length), true),
      ).toBe('根据报告');
  });
  it('identifies stored tool responses without hiding similarly named documents', () => {
    const objectId = '00000000-0000-4000-8000-000000000001';
    const fileName = `tool-result-web-search-${objectId}.txt`;
    expect(isToolResultFile(fileName, objectId)).toBe(true);
    expect(
      isToolResultExport({
        fileName,
        objectId,
        changeSummary: `Tool result web.search; Run run-1; call call-1`,
      }),
    ).toBe(true);
    expect(
      isToolResultExport({ fileName, objectId, changeSummary: null }),
    ).toBe(false);
    expect(
      isToolResultExport({
        fileName: 'tool-result-web-search-notes.txt',
        objectId,
        changeSummary: 'Research notes',
      }),
    ).toBe(false);
  });
  it('unwraps actual search output and keeps source links without making up content', () => {
    expect(
      searchResultDocument(
        JSON.stringify({
          provider: 'test',
          query: '发布消息',
          output:
            '[官方公告](https://example.com/news)\n实际摘录citeturn0search0 [wordlim: 200]',
        }),
      ),
    ).toEqual({
      query: '发布消息',
      body: '[官方公告](https://example.com/news)\n实际摘录 ',
    });
    expect(searchResultDocument('plain text')).toBeNull();
    expect(searchResultDocument('{"query":"x","output":{}}')).toBeNull();
  });
  it('keeps currency in search snippets from becoming a math formula', () => {
    expect(
      searchResultDocument(
        JSON.stringify({
          provider: 'test',
          query: '股价',
          output: 'Revenue $100 and price $25.',
        }),
      )?.body,
    ).toBe('Revenue \\$100 and price \\$25.');
  });
});
