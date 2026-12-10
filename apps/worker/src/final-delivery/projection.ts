import { configuredPublicOrigin, parseTrustedPublicOrigin } from '../config.js';
import { createDeliveryMarkup } from './markup.js';
import { resolveRelativeManagedFileLink, type MarkdownNode } from './policy.js';

const MAX_TEXT_BYTES = 256_000;
const MAX_NODES = 20_000;

function isAsciiWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function skipWhitespace(text: string, index: number, end: number): number {
  let cursor = index;
  while (cursor < end && isAsciiWhitespace(text[cursor])) cursor++;
  return cursor;
}

/** Skip a CommonMark inline code span starting at `start` (`text[start] === '`'`). */
function skipCodeSpan(text: string, start: number, end: number): number {
  let ticks = 0;
  while (start + ticks < end && text[start + ticks] === '`') ticks++;
  let cursor = start + ticks;
  while (cursor < end) {
    if (text[cursor] === '`') {
      let run = 0;
      while (cursor + run < end && text[cursor + run] === '`') run++;
      if (run === ticks) return cursor + run;
      cursor += run;
      continue;
    }
    cursor++;
  }
  return start + ticks;
}

/**
 * Find the closing `]` for a bracketed label starting at `openBracket` (`[`).
 * Set `allowCodeSpans` for inline image alt text; reference definitions do not
 * interpret code spans inside their labels.
 */
function findClosingBracket(
  text: string,
  openBracket: number,
  end: number,
  allowCodeSpans: boolean,
): number {
  let depth = 0;
  let i = openBracket;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (allowCodeSpans && ch === '`') {
      i = skipCodeSpan(text, i, end);
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** Parse a CommonMark destination token starting after `(` or `:`. */
function parseDestinationSpan(
  text: string,
  start: number,
  end: number,
): { start: number; end: number; angleBracketed: boolean } | null {
  const cursor = skipWhitespace(text, start, end);
  if (cursor >= end) return null;
  if (text[cursor] === '<') {
    for (let i = cursor + 1; i < end; i++) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < end) {
        i++;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '<') return null;
      if (ch === '>')
        return { start: cursor, end: i + 1, angleBracketed: true };
    }
    return null;
  }
  let depth = 0;
  let i = cursor;
  while (i < end) {
    const ch = text[i]!;
    if (isAsciiWhitespace(ch)) break;
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) break;
      depth--;
    }
    i++;
  }
  return i > cursor ? { start: cursor, end: i, angleBracketed: false } : null;
}

function findNodeDestinationSpan(
  text: string,
  node: MarkdownNode,
): { start: number; end: number; angleBracketed: boolean } | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    start === undefined ||
    end === undefined ||
    start < 0 ||
    end > text.length
  )
    return null;

  if (node.type === 'link') {
    if (text[start] !== '[') return null;
    const afterChildren = node.children?.at(-1)?.position?.end?.offset;
    let close = -1;
    if (afterChildren !== undefined && afterChildren >= start + 1) {
      const candidate = skipWhitespace(text, afterChildren, end);
      if (candidate < end && text[candidate] === ']') close = candidate;
    }
    if (close < 0) close = findClosingBracket(text, start, end, true);
    if (close < 0 || close + 1 >= end || text[close + 1] !== '(') return null;
    return parseDestinationSpan(text, close + 2, end);
  }

  if (node.type === 'image') {
    if (text[start] !== '!' || text[start + 1] !== '[') return null;
    const close = findClosingBracket(text, start + 1, end, true);
    if (close < 0 || close + 1 >= end || text[close + 1] !== '(') return null;
    return parseDestinationSpan(text, close + 2, end);
  }

  if (node.type === 'definition') {
    if (text[start] !== '[') return null;
    const close = findClosingBracket(text, start, end, false);
    if (close < 0 || close + 1 >= end || text[close + 1] !== ':') return null;
    return parseDestinationSpan(text, close + 2, end);
  }

  return null;
}

/**
 * Projects AllRice managed file links in an assistant reply so they remain
 * natively clickable in DSH `MarkdownText` (whose `sanitizeUrl` requires an
 * explicit `http:` or `https:` URL):
 *
 * 1. Strips the DSH `sandbox:` prefix from `/api/v1/files/` routes (preserving
 *    existing behavior for all other `sandbox:` links).
 * 2. When a trusted public site origin is configured (`ALLRICE_PUBLIC_URL` or
 *    explicit `options.publicOrigin`), upgrades canonical relative managed file
 *    links (`/api/v1/files/<uuid>(/download)?(?name=...)?`) in Markdown
 *    `link`, `image`, and `definition` nodes to same-origin absolute URLs.
 *
 * Never rewrites foreign origins, protocol-relative URLs, non-HTTP(S) schemes,
 * malformed IDs, unsupported queries/fragments, or code/quoted examples,
 * preserving deterministic delivery policy equivalence (`meaning(native) ===
 * meaning(projected)`).
 */
export function projectFinalDeliveryManagedLinks(
  answer: string,
  options: { publicOrigin?: string | null } = {},
): string {
  const unboxed = answer.replaceAll('sandbox:/api/v1/files/', '/api/v1/files/');
  const origin =
    options.publicOrigin !== undefined
      ? parseTrustedPublicOrigin(options.publicOrigin)
      : configuredPublicOrigin();
  if (
    !origin ||
    !/api/i.test(unboxed) ||
    Buffer.byteLength(unboxed, 'utf8') > MAX_TEXT_BYTES
  )
    return unboxed;

  let root: MarkdownNode;
  try {
    root = createDeliveryMarkup().markdown(unboxed);
  } catch {
    return unboxed;
  }
  if (root.type !== 'root') return unboxed;

  const edits: { start: number; end: number; replacement: string }[] = [];
  let visited = 0;
  let aborted = false;

  const walk = (node: MarkdownNode): void => {
    if (aborted) return;
    if (++visited > MAX_NODES) {
      aborted = true;
      return;
    }
    if (['code', 'inlineCode', 'blockquote'].includes(node.type)) return;
    if (
      (node.type === 'link' ||
        node.type === 'image' ||
        node.type === 'definition') &&
      typeof node.url === 'string'
    ) {
      const upgraded = resolveRelativeManagedFileLink(node.url, origin);
      if (upgraded) {
        const span = findNodeDestinationSpan(unboxed, node);
        if (span) {
          const needsAngles = span.angleBracketed || /[\s<>()]/.test(upgraded);
          edits.push({
            start: span.start,
            end: span.end,
            replacement: needsAngles ? `<${upgraded}>` : upgraded,
          });
        }
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);

  if (aborted || edits.length === 0) return unboxed;
  edits.sort((a, b) => b.start - a.start);
  let projected = unboxed;
  let lastStart = projected.length;
  for (const edit of edits) {
    // Reject overlapping spans defensively rather than corrupting Markdown.
    if (edit.end > lastStart) return unboxed;
    projected =
      projected.slice(0, edit.start) +
      edit.replacement +
      projected.slice(edit.end);
    lastStart = edit.start;
  }
  return projected;
}
