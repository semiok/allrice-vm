import { fromMarkdown } from 'mdast-util-from-markdown';

export function isToolResultFile(fileName: string, objectId: string) {
  return (
    fileName.startsWith('tool-result-') && fileName.endsWith(`-${objectId}.txt`)
  );
}

export function isToolResultExport(version: {
  fileName: string;
  objectId: string;
  changeSummary: string | null;
}) {
  const tool = /^Tool result ([\w.]+); Run [\w-]+; call .+$/.exec(
    version.changeSummary ?? '',
  )?.[1];
  return (
    !!tool &&
    version.fileName ===
      `tool-result-${tool.replaceAll('.', '-')}-${version.objectId}.txt`
  );
}

/** An actual stored web-search response, never a synthesized research summary. */
export function searchResultDocument(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.query !== 'string' ||
      typeof record.output !== 'string' ||
      typeof record.provider !== 'string'
    )
      return null;
    // Provider citation tokens are opaque outside the original model response.
    return {
      query: record.query,
      body: displaySearchCitations(record.output)
        .replace(/\[wordlim:\s*\d+\]/g, '')
        // Search snippets contain currency, not authored TeX. Preserve prices
        // when the native Markdown renderer would otherwise pair dollar signs.
        .replace(/(?<!\\)\$(?=\s*\d)/g, '\\$'),
    };
  } catch {
    return null;
  }
}
const citation = /\uE200cite(?:\uE202turn\d+[a-z]+\d+)+\uE201/g;
const pendingCitation =
  /\uE200(?:c(?:i(?:t(?:e(?:\uE202[\da-z\uE202]*)?)?)?)?)?$/;

export function displayCitationText(text: string, streaming: boolean) {
  const display = text.replace(citation, '');
  return streaming ? display.replace(pendingCitation, '') : display;
}

type MarkdownNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: readonly MarkdownNode[];
};

/** Display projection of provider markers. Preserve source offsets, authored
 * Markdown, math, code and the normal links produced by Responses annotations. */
export function displaySearchCitations(text: string, streaming = false) {
  if (!text.includes('\uE200')) return text;
  const ast = fromMarkdown(text);
  const edits: { start: number; end: number; display: string }[] = [];
  function visit(node: MarkdownNode) {
    if (node.type !== 'text') {
      node.children?.forEach(visit);
      return;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const original = text.slice(start, end);
    // TeX delimiters written as Markdown escapes also belong to the author.
    const parts = original.split(
      /(\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|(?<![\\$])\$(?!\s|\$)[^\n]*?(?<![\\\s])\$(?!\d|\$))/,
    );
    const display = parts
      .map((part, index) => {
        if (index % 2) return part;
        return displayCitationText(
          part,
          streaming && end === text.length && index === parts.length - 1,
        );
      })
      .join('');
    if (display !== original) edits.push({ start, end, display });
  }
  ast.children.forEach(visit);
  for (const { start, end, display } of edits.reverse())
    text = text.slice(0, start) + display + text.slice(end);
  return text;
}
