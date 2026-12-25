import {
  createLinkedAbortSignal,
  type LinkedAbortSignal,
} from '@allrice/person-vm';
import type { WebSearchSource } from '@deepseek-ai/dsh-web';
import { EgressError } from '@allrice/egress-gateway';
import { DshClientCleanupError } from '../../harness/dsh-client-cleanup.js';
import {
  searchWhileAuthorized,
  type JoinedSearchProvider,
} from '../production-web-search.js';

export type AccountCodexSearchSlot = Readonly<{
  slot: 1 | 2;
  model: string;
  revoked: AbortSignal;
  assertCurrent(signal: AbortSignal): Promise<void>;
}>;

type CodexSearch = (
  query: string,
  maxResults: number,
  signal: AbortSignal,
  selection: Pick<AccountCodexSearchSlot, 'slot' | 'model' | 'assertCurrent'>,
) => Promise<{
  output: string;
  results: readonly unknown[];
  truncated?: boolean;
}>;

function optionalText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const inlineCodeOrCitation =
  /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|\uE200cite(?:\uE202turn\d+[a-z]+\d+)+\uE201/g;
const fenceLine = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;

function displayCodexSearchOutput(
  output: string,
  sources: readonly WebSearchSource[],
) {
  const snippets = new Set(
    sources.flatMap(({ snippet }) => (snippet ? [snippet.trim()] : [])),
  );
  let fence: { delimiter: string; quoteDepth: number } | undefined;
  let previousWasExcerpt = false;
  return output
    .split(/(\r?\n)/)
    .map((line, index, lines) => {
      if (index % 2 !== 0) return line;
      const quote = line.match(/^(?:[ \t]*>)+[ \t]?/)?.[0] ?? '';
      const quoteDepth = quote.match(/>/g)?.length ?? 0;
      const content = line.slice(quote.length);
      const [, delimiter, tail = ''] = content.match(fenceLine) ?? [];
      if (fence && quoteDepth < fence.quoteDepth) fence = undefined;
      if (fence) {
        if (
          delimiter?.startsWith(fence.delimiter) &&
          !tail.trim() &&
          content.trimStart().startsWith(fence.delimiter)
        )
          fence = undefined;
        return line;
      }
      if (delimiter && (delimiter.startsWith('~') || !tail.includes('`'))) {
        fence = { delimiter, quoteDepth };
        previousWasExcerpt = false;
        return line;
      }
      if (/^(?: {4}|\t)/.test(content)) {
        previousWasExcerpt = false;
        return line;
      }
      // Strip only the opaque hosted-search token, outside inline literals.
      const display = line.replace(inlineCodeOrCitation, (token, delimiter) =>
        delimiter ? token : '',
      );
      // A bare thematic rule becomes a Setext heading when it touches an
      // excerpt. Only separate identifiable snippets and pipe rows. Normal
      // Setext headings and GFM table delimiter rows keep their syntax.
      const thematicRule = /^ {0,3}-{3,}[ \t]*$/.test(display);
      const separate = previousWasExcerpt && thematicRule;
      previousWasExcerpt =
        !thematicRule &&
        (display !== line ||
          snippets.has(display.trim()) ||
          /^\s*\|.*\|\s*$|[^\s|]\s+\|\s+[^\s|]/.test(display));
      return separate ? lines[index - 1] + display : display;
    })
    .join('');
}

function sourceFromCodex(value: unknown): WebSearchSource | null {
  if (!value || typeof value !== 'object' || !('url' in value)) return null;
  if (typeof value.url !== 'string') return null;
  const url = URL.parse(value.url);
  if (
    !url ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password
  )
    return null;
  const { title, snippet, publishedAt } = value as Record<string, unknown>;
  return {
    url: url.href,
    title: optionalText(title),
    snippet: optionalText(snippet),
    publishedAt: optionalText(publishedAt),
  };
}

/** Select the provider before dispatch. A failing paid request never becomes a
 * second request against a subscription. The Codex adapter returns the rc.2
 * ctx.web result shape only after the original broker has joined. */
export function selectAccountSearchProvider(
  deepSeek: JoinedSearchProvider | undefined,
  resolveSlot:
    ((signal: AbortSignal) => Promise<AccountCodexSearchSlot>) | undefined,
  searchCodex: CodexSearch,
): JoinedSearchProvider | undefined {
  if (deepSeek || !resolveSlot) return deepSeek;
  return {
    codex: true,
    async search(
      { query, maxResults },
      signal,
      withRequestWrite,
      reportFailure,
    ) {
      // The child broker has no callback for a completed outbound write.
      // Queries carrying BrandMedia authority require that exact fence.
      if (withRequestWrite) {
        const error = new EgressError('DENIED');
        reportFailure?.({
          stage: 'slot_resolve',
          error,
          aborted: signal.aborted,
        });
        return { ok: false, error };
      }
      let stage: 'slot_resolve' | 'slot_renew' | 'codex_broker' =
        'slot_resolve';
      let active = signal;
      let lifetime: LinkedAbortSignal | undefined;
      let revoked: AbortSignal | undefined;
      let renewalFailure: { error: unknown; aborted: boolean } | undefined;
      try {
        signal.throwIfAborted();
        const checkedAt = performance.now();
        const selected = await resolveSlot(signal);
        revoked = selected.revoked;
        lifetime = createLinkedAbortSignal([signal, selected.revoked]);
        active = lifetime.signal;
        stage = 'slot_renew';
        active.throwIfAborted();
        async function assertCurrent(current: AbortSignal) {
          try {
            await selected.assertCurrent(current);
          } catch (error) {
            if (!current.aborted) renewalFailure = { error, aborted: false };
            throw error;
          }
        }
        stage = 'codex_broker';
        return await searchWhileAuthorized(
          async (running) => {
            const result = await searchCodex(query, maxResults ?? 10, running, {
              ...selected,
              assertCurrent,
            });
            await assertCurrent(running);
            running.throwIfAborted();
            const sources = result.results.flatMap((value) => {
              const source = sourceFromCodex(value);
              return source ? [source] : [];
            });
            return {
              ok: true as const,
              authority: selected,
              value: {
                content: optionalText(
                  displayCodexSearchOutput(result.output, sources),
                ),
                sources,
                truncated: result.truncated === true,
              },
            };
          },
          active,
          selected.assertCurrent,
          checkedAt,
          (error) => {
            renewalFailure = { error, aborted: true };
          },
        );
      } catch (error) {
        if (
          renewalFailure ||
          (revoked?.aborted && active.reason === revoked.reason)
        )
          stage = 'slot_renew';
        // The Host owns classification when its caller signal canceled this broker.
        if (
          renewalFailure ||
          !signal.aborted ||
          active.reason !== signal.reason
        )
          reportFailure?.({
            stage,
            error: renewalFailure?.error ?? error,
            aborted: active.aborted || !!renewalFailure?.aborted,
          });
        if (error instanceof DshClientCleanupError) throw error;
        return { ok: false, error };
      } finally {
        lifetime?.dispose();
      }
    },
  };
}
