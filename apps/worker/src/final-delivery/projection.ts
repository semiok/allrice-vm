import { configuredPublicOrigin, parseTrustedPublicOrigin } from '../config.js';
import { createDeliveryMarkup } from './markup.js';
import {
  resolveRelativeManagedFileLink,
  type DeliveryMarkup,
  type MarkdownNode,
} from './policy.js';

const MAX_TEXT_BYTES = 256_000;
const MAX_NODES = 20_000;
const MAX_DESTINATION_PROBES = 8;
const DESTINATION_PROBE_URL = 'https://destination-probe.invalid/p';

type DestinationSpan = {
  kind: 'destination' | 'autolink';
  start: number;
  end: number;
  angleBracketed: boolean;
};

function isAsciiWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function skipWhitespace(text: string, index: number, end: number): number {
  let cursor = index;
  while (cursor < end && isAsciiWhitespace(text[cursor])) cursor++;
  return cursor;
}

/**
 * Find the closing `]` for a CommonMark reference definition label starting at
 * `openBracket` (`[`). Reference definition labels do not interpret code spans
 * or nested unescaped brackets.
 */
function findDefinitionClosingBracket(
  text: string,
  openBracket: number,
  end: number,
): number {
  let i = openBracket + 1;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === '[') return -1;
    if (ch === ']') return i;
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

/** Skip an optional CommonMark link title (`"..."`, `'...'`, or `(...)`). */
function skipOptionalTitle(text: string, start: number, end: number): number {
  const afterSpace = skipWhitespace(text, start, end);
  if (afterSpace === start || afterSpace >= end) return start;
  const open = text[afterSpace];
  const close =
    open === '"' ? '"' : open === "'" ? "'" : open === '(' ? ')' : null;
  if (!close) return start;
  let i = afterSpace + 1;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      const lineEnd = ch === '\r' && text[i + 1] === '\n' ? i + 2 : i + 1;
      let probe = lineEnd;
      while (probe < end && (text[probe] === ' ' || text[probe] === '\t'))
        probe++;
      if (probe < end && (text[probe] === '\n' || text[probe] === '\r'))
        return start;
      i = lineEnd;
      continue;
    }
    if (ch === close) return i + 1;
    i++;
  }
  return start;
}

/** Verify a sliced destination token parses back to the exact `node.url`. */
function matchesParsedDestination(
  rawSpan: string,
  expectedUrl: string,
  markup: DeliveryMarkup,
): boolean {
  try {
    const parsed = markup.markdown(`[x](${rawSpan})`);
    const paragraph = parsed.children?.[0];
    const link = paragraph?.children?.[0];
    return (
      parsed.children?.length === 1 &&
      paragraph?.type === 'paragraph' &&
      paragraph.children?.length === 1 &&
      link?.type === 'link' &&
      link.url === expectedUrl
    );
  } catch {
    return false;
  }
}

/**
 * Verify that replacing `[span.start, span.end]` inside the node's own slice
 * changes the parsed node's `url` to the sentinel probe URL (preserving node
 * type). This mathematically guarantees we never rewrite alt text or titles.
 */
function verifiesNodeDestinationSlice(
  text: string,
  nodeStart: number,
  nodeEnd: number,
  nodeType: 'link' | 'image' | 'definition',
  span: { start: number; end: number; angleBracketed: boolean },
  markup: DeliveryMarkup,
): boolean {
  const relStart = span.start - nodeStart;
  const relEnd = span.end - nodeStart;
  const nodeSlice = text.slice(nodeStart, nodeEnd);
  const probeReplacement = span.angleBracketed
    ? `<${DESTINATION_PROBE_URL}>`
    : DESTINATION_PROBE_URL;
  const probed =
    nodeSlice.slice(0, relStart) + probeReplacement + nodeSlice.slice(relEnd);
  try {
    const parsed = markup.markdown(probed);
    if (nodeType === 'definition') {
      const def = parsed.children?.[0];
      return (
        parsed.children?.length === 1 &&
        def?.type === 'definition' &&
        def.url === DESTINATION_PROBE_URL
      );
    }
    const paragraph = parsed.children?.[0];
    const child = paragraph?.children?.[0];
    return (
      parsed.children?.length === 1 &&
      paragraph?.type === 'paragraph' &&
      paragraph.children?.length === 1 &&
      child?.type === nodeType &&
      child.url === DESTINATION_PROBE_URL
    );
  } catch {
    return false;
  }
}

/** Verify a sliced `<...>` token parses back to an autolink with exact `node.url`. */
function matchesAutolink(
  rawAutolink: string,
  expectedUrl: string,
  markup: DeliveryMarkup,
): boolean {
  try {
    const parsed = markup.markdown(rawAutolink);
    const paragraph = parsed.children?.[0];
    const link = paragraph?.children?.[0];
    return (
      parsed.children?.length === 1 &&
      paragraph?.type === 'paragraph' &&
      paragraph.children?.length === 1 &&
      link?.type === 'link' &&
      link.url === expectedUrl
    );
  } catch {
    return false;
  }
}

function matchInlineDestinationAtClose(
  text: string,
  nodeStart: number,
  close: number,
  end: number,
  nodeType: 'link' | 'image',
  expectedUrl: string,
  markup: DeliveryMarkup,
): DestinationSpan | null {
  if (close + 1 >= end - 1 || text[close] !== ']' || text[close + 1] !== '(')
    return null;
  const span = parseDestinationSpan(text, close + 2, end - 1);
  if (!span) return null;
  const afterTitle = skipOptionalTitle(text, span.end, end - 1);
  if (skipWhitespace(text, afterTitle, end - 1) !== end - 1) return null;
  if (
    !matchesParsedDestination(
      text.slice(span.start, span.end),
      expectedUrl,
      markup,
    ) ||
    !verifiesNodeDestinationSlice(text, nodeStart, end, nodeType, span, markup)
  )
    return null;
  return { kind: 'destination', ...span };
}

function findInlineDestinationRightToLeft(
  text: string,
  nodeStart: number,
  openBracket: number,
  end: number,
  nodeType: 'link' | 'image',
  expectedUrl: string,
  markup: DeliveryMarkup,
): DestinationSpan | null {
  let probes = 0;
  for (let close = end - 2; close > openBracket; close--) {
    if (text[close] !== ']' || text[close + 1] !== '(') continue;
    const span = parseDestinationSpan(text, close + 2, end - 1);
    if (!span) continue;
    const afterTitle = skipOptionalTitle(text, span.end, end - 1);
    if (skipWhitespace(text, afterTitle, end - 1) !== end - 1) continue;
    if (++probes > MAX_DESTINATION_PROBES) return null;
    if (
      matchesParsedDestination(
        text.slice(span.start, span.end),
        expectedUrl,
        markup,
      ) &&
      verifiesNodeDestinationSlice(text, nodeStart, end, nodeType, span, markup)
    )
      return { kind: 'destination', ...span };
  }
  return null;
}

function findNodeDestinationSpan(
  text: string,
  node: MarkdownNode,
  markup: DeliveryMarkup,
): DestinationSpan | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    typeof node.url !== 'string' ||
    start === undefined ||
    end === undefined ||
    start < 0 ||
    end > text.length ||
    end <= start
  )
    return null;

  if (node.type === 'link') {
    if (text[start] === '<' && text[end - 1] === '>') {
      const raw = text.slice(start, end);
      if (
        !raw.includes('\n') &&
        !raw.includes('\r') &&
        matchesAutolink(raw, node.url, markup)
      )
        return { kind: 'autolink', start, end, angleBracketed: true };
      return null;
    }
    if (text[start] !== '[' || text[end - 1] !== ')') return null;
    const afterChildren = node.children?.at(-1)?.position?.end?.offset;
    if (afterChildren !== undefined && afterChildren >= start + 1) {
      const candidate = skipWhitespace(text, afterChildren, end - 1);
      if (candidate < end - 1 && text[candidate] === ']') {
        const span = matchInlineDestinationAtClose(
          text,
          start,
          candidate,
          end,
          'link',
          node.url,
          markup,
        );
        if (span) return span;
      }
    }
    return findInlineDestinationRightToLeft(
      text,
      start,
      start,
      end,
      'link',
      node.url,
      markup,
    );
  }

  if (node.type === 'image') {
    if (text[start] !== '!' || text[start + 1] !== '[' || text[end - 1] !== ')')
      return null;
    return findInlineDestinationRightToLeft(
      text,
      start,
      start + 1,
      end,
      'image',
      node.url,
      markup,
    );
  }

  if (node.type === 'definition') {
    if (text[start] !== '[') return null;
    const close = findDefinitionClosingBracket(text, start, end);
    if (close < 0 || close + 1 >= end || text[close + 1] !== ':') return null;
    const span = parseDestinationSpan(text, close + 2, end);
    if (!span) return null;
    const afterTitle = skipOptionalTitle(text, span.end, end);
    if (skipWhitespace(text, afterTitle, end) !== end) return null;
    if (
      !matchesParsedDestination(
        text.slice(span.start, span.end),
        node.url,
        markup,
      ) ||
      !verifiesNodeDestinationSlice(
        text,
        start,
        end,
        'definition',
        span,
        markup,
      )
    )
      return null;
    return { kind: 'destination', ...span };
  }

  return null;
}

/**
 * Projects AllRice managed file links in an assistant reply so they remain
 * natively clickable in DSH `MarkdownText` (whose `sanitizeUrl` requires an
 * explicit `http:` or `https:` URL):
 *
 * 1. Walks Markdown AST `link`, `image`, and `definition` nodes outside
 *    `code`, `inlineCode`, and `blockquote`.
 * 2. When a trusted public site origin is configured (`ALLRICE_PUBLIC_URL` or
 *    explicit `options.publicOrigin`), upgrades canonical relative managed file
 *    links (`/api/v1/files/<uuid>(/download)?(?name=...)?`, including `sandbox:`
 *    inline links and `<sandbox:/api/v1/files/...>` autolinks) to same-origin
 *    absolute URLs with Markdown/GFM-safe query percent-encoding.
 * 3. Strips the DSH `sandbox:` prefix on inline/definition `/api/v1/files/`
 *    destinations when no trusted origin is configured or the target is a
 *    non-canonical `sandbox:/api/v1/files/` path (without breaking `<sandbox:...>`
 *    CommonMark autolinks or touching code/quoted examples).
 *
 * Never rewrites foreign origins, protocol-relative URLs, non-HTTP(S) schemes,
 * malformed IDs, unsupported queries/fragments, or code/quoted examples, and
 * refuses to expand past `MAX_TEXT_BYTES`, preserving deterministic delivery
 * policy equivalence (`meaning(native) === meaning(projected)`).
 */
export function projectFinalDeliveryManagedLinks(
  answer: string,
  options: { publicOrigin?: string | null } = {},
): string {
  const origin =
    options.publicOrigin !== undefined
      ? parseTrustedPublicOrigin(options.publicOrigin)
      : configuredPublicOrigin();
  if (
    (!origin && !answer.includes('sandbox:')) ||
    !/api/i.test(answer) ||
    Buffer.byteLength(answer, 'utf8') > MAX_TEXT_BYTES
  )
    return answer;

  const markup = createDeliveryMarkup();
  let root: MarkdownNode;
  try {
    root = markup.markdown(answer);
  } catch {
    return answer;
  }
  if (root.type !== 'root') return answer;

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
      const upgraded = origin
        ? resolveRelativeManagedFileLink(node.url, origin)
        : null;
      const shouldStripSandbox =
        !upgraded && node.url.startsWith('sandbox:/api/v1/files/');
      if (upgraded || shouldStripSandbox) {
        const span = findNodeDestinationSpan(answer, node, markup);
        if (span) {
          if (span.kind === 'autolink') {
            // Only rewrite `<sandbox:/api/v1/files/...>` when upgrading to an
            // explicit `http(s)` URL; stripping `sandbox:` without a scheme
            // turns a valid CommonMark autolink into plain text.
            if (upgraded) {
              edits.push({
                start: span.start,
                end: span.end,
                replacement: `<${upgraded}>`,
              });
            }
          } else if (upgraded) {
            const needsAngles =
              span.angleBracketed || /[\s<>()]/.test(upgraded);
            edits.push({
              start: span.start,
              end: span.end,
              replacement: needsAngles ? `<${upgraded}>` : upgraded,
            });
          } else if (shouldStripSandbox) {
            const raw = answer.slice(span.start, span.end);
            const inner = span.angleBracketed ? raw.slice(1, -1) : raw;
            if (inner.startsWith('sandbox:/api')) {
              const stripped = inner.slice('sandbox:'.length);
              edits.push({
                start: span.start,
                end: span.end,
                replacement: span.angleBracketed ? `<${stripped}>` : stripped,
              });
            }
          }
        }
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);

  if (aborted || edits.length === 0) return answer;
  edits.sort((a, b) => b.start - a.start);
  let projected = answer;
  let lastStart = projected.length;
  for (const edit of edits) {
    // Reject overlapping spans defensively rather than corrupting Markdown.
    if (edit.end > lastStart) return answer;
    projected =
      projected.slice(0, edit.start) +
      edit.replacement +
      projected.slice(edit.end);
    lastStart = edit.start;
  }
  if (Buffer.byteLength(projected, 'utf8') > MAX_TEXT_BYTES) return answer;
  return projected;
}
