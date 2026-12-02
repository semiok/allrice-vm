import type { WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web';
import { searchCodexHostedWeb } from '../../codex-search-broker.js';
import { HandlerError } from '../../errors.js';
import { getMarketHistory, getMarketQuote } from '../../market-data.js';
import { fetchPublicWebPage } from '../../web-fetch.js';
import {
  readWechatArticle,
  searchWechatArticles,
} from '../../wechat-articles.js';
import { limitValue, stringValue } from '../input-values.js';
import type { ResearchToolOverrides, RiceToolResult } from '../types.js';

export type { ResearchToolOverrides } from '../types.js';

const researchToolNames = new Set([
  'web.search',
  'web.fetch',
  'wechat.article.search',
  'wechat.article.read',
  'market.quote',
  'market.history',
]);

export type ResearchToolName =
  | 'web.search'
  | 'web.fetch'
  | 'wechat.article.search'
  | 'wechat.article.read'
  | 'market.quote'
  | 'market.history';

export function isResearchToolName(name: string): name is ResearchToolName {
  return researchToolNames.has(name);
}

export async function executeResearchTool(input: {
  name: ResearchToolName;
  arguments: Record<string, unknown>;
  overrides?: ResearchToolOverrides;
  signal?: AbortSignal;
}): Promise<RiceToolResult> {
  const args = input.arguments;
  const { signal } = input;
  signal?.throwIfAborted();
  if (input.name === 'web.search') {
    const query = stringValue(args.query, 'query');
    if (query.length > 2_000) {
      throw new HandlerError(
        'TOOL_INPUT_INVALID',
        'query 不能超过 2000 个字符',
        false,
      );
    }
    const search = await (input.overrides?.codexSearch ?? searchCodexHostedWeb)(
      query,
      limitValue(args.maxResults, 5, 10),
      input.signal,
    );
    signal?.throwIfAborted();
    return {
      // Internal transport of the public provider contract. DSH alone renders it.
      modelContent: JSON.stringify({
        content: search.output,
        sources: search.results.map(searchSource),
        truncated: search.truncated ?? false,
      } satisfies WebSearchResult),
      summary: `已通过 Codex 检索“${query}”`,
      itemCount: search.results.length,
    };
  }
  if (input.name === 'web.fetch') {
    const page = await (input.overrides?.webFetch ?? fetchPublicWebPage)(
      stringValue(args.url, 'url'),
      input.signal,
    );
    signal?.throwIfAborted();
    return {
      modelContent: JSON.stringify(page),
      summary: `已读取 ${new URL(page.url).hostname}`,
      itemCount: 1,
    };
  }
  if (input.name === 'wechat.article.search') {
    const query = stringValue(args.query, 'query');
    const limit = limitValue(args.limit, 5, 10);
    const search = input.overrides?.wechatSearch ?? searchWechatArticles;
    const articles = await (signal
      ? search(query, limit, { signal })
      : search(query, limit));
    signal?.throwIfAborted();
    return {
      modelContent: JSON.stringify({
        provider: 'sogou-weixin',
        query,
        retrievedAt: new Date().toISOString(),
        results: articles,
      }),
      summary: `找到 ${articles.length} 篇公众号公开文章`,
      itemCount: articles.length,
    };
  }
  if (input.name === 'wechat.article.read') {
    const url = stringValue(args.url, 'url');
    const read = input.overrides?.wechatRead ?? readWechatArticle;
    const article = await (signal ? read(url, { signal }) : read(url));
    signal?.throwIfAborted();
    return {
      modelContent: JSON.stringify(article),
      summary: `已读取公众号文章《${article.title}》`,
      itemCount: 1,
    };
  }
  if (input.name === 'market.quote') {
    const quote = await (input.overrides?.marketQuote ?? getMarketQuote)(
      stringValue(args.symbol, 'symbol'),
      signal,
    );
    signal?.throwIfAborted();
    return {
      modelContent: JSON.stringify(quote),
      summary: `已查询 ${quote.symbol} 公开行情`,
      itemCount: 1,
    };
  }
  const history = await (input.overrides?.marketHistory ?? getMarketHistory)(
    {
      symbol: stringValue(args.symbol, 'symbol'),
      ...(typeof args.range === 'string' ? { range: args.range } : {}),
      ...(typeof args.interval === 'string' ? { interval: args.interval } : {}),
    },
    signal,
  );
  signal?.throwIfAborted();
  return {
    modelContent: JSON.stringify(history),
    summary: `已查询 ${history.symbol} · ${history.range} 历史行情`,
    itemCount: history.rows.length,
  };
}

function searchSource(value: unknown): WebSearchSource {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HandlerError(
      'WEB_SEARCH_RESULT_INVALID',
      '搜索来源格式无效',
      false,
    );
  const source = value as Record<string, unknown>;
  if (typeof source.url !== 'string' || !source.url)
    throw new HandlerError(
      'WEB_SEARCH_RESULT_INVALID',
      '搜索来源缺少 URL',
      false,
    );
  const fields: { title?: string; snippet?: string; publishedAt?: string } = {};
  for (const key of ['title', 'snippet', 'publishedAt'] as const) {
    if (source[key] === undefined || source[key] === null) continue;
    if (typeof source[key] !== 'string')
      throw new HandlerError(
        'WEB_SEARCH_RESULT_INVALID',
        '搜索来源字段格式无效',
        false,
      );
    fields[key] = source[key];
  }
  return { url: source.url, ...fields };
}
