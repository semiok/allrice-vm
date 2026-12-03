import { parseDocument } from 'yaml';

export function readSkillFrontmatter(
  text: string,
): Record<string, unknown> | undefined {
  // Validate a bounded YAML header separately, before invoking the native file provider.
  const lines = text.split(/\r?\n/u);
  if (lines[0]?.replace(/^\uFEFF/u, '') !== '---') return;
  const end = lines.indexOf('---', 1);
  if (end < 0) return;
  const source = lines.slice(1, end).join('\n');
  const document = parseDocument(source);
  if (document.errors.length) return;
  try {
    const value: unknown = document.toJS({ maxAliasCount: 0 });
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    return;
  }
}
