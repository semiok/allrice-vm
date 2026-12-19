/* global AbortController */
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import Web from '@deepseek-ai/dsh-web';
import * as Timeout from '@deepseek-ai/dsh-tool-call-timeout-policy';
import * as NativeWeb from '@deepseek-ai/dsh-tool-web';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeWeb } from './allrice-native-web.mjs';
import { executeResearchTool } from '../src/tool-broker/handlers/research.ts';
import {
  executeNativeTool,
  loadFixtureToolRuntime,
} from '../test/native-tool-call.fixture.ts';
import {
  createWebCallScope,
  requestCancellableWeb,
} from './allrice-web-cancellation.mjs';

const contexts = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
});
async function webRuntime() {
  const ctx = new Context();
  contexts.push(ctx);
  await loadFixtureToolRuntime(ctx);
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(AgentRegistry).await();
  await ctx.plugin(LlmRuntime).await();
  await ctx.plugin(AgentLoop, {}).await();
  await ctx.plugin(Web, {}).await();
  await ctx.plugin(Timeout).await();
  return ctx;
}

async function fixture(broker, enabled = ['web.search', 'web.fetch']) {
  const ctx = await webRuntime();
  installNativeWeb(ctx, broker)(new Set(enabled));
  const root = (await ctx.agents.create({ sessionId: 'root' })).agent;
  return {
    ctx,
    root,
    call: async (
      name,
      args,
      id = 'call',
      agent = 'root',
      signal = new AbortController().signal,
    ) =>
      executeNativeTool(ctx.tools, {
        name,
        arguments: args,
        callId: id,
        agent:
          ctx.agents.get(agent) ??
          (await ctx.agents.create({ sessionId: agent })).agent,
        signal,
      }),
  };
}

async function upstreamFixture(config) {
  const ctx = await webRuntime();
  const provider = { id: 'local-test', available: () => true };
  const unexpected = () => {
    throw Error('Upstream schema comparison made a network request');
  };
  ctx.web.registerSearchProvider({ ...provider, search: unexpected });
  ctx.web.registerFetchProvider({ ...provider, fetch: unexpected });
  await ctx
    .plugin(NativeWeb, { ...config, fetchMaxOutputChars: 12000 })
    .await();
  const root = (await ctx.agents.create({ sessionId: 'root' })).agent;
  return ctx.systemPrompt.assemble({ scope: root, agent: root });
}
const text = (result) =>
  result.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('');
const reply = (value) => ({
  modelContent: JSON.stringify(value),
  summary: 'fixture',
});

it('uses upstream schemas, guidance and budgets; only the frozen tools are registered', async () => {
  const f = await fixture(vi.fn(), ['web.fetch']);
  const upstream = await upstreamFixture({ search: false });
  const actual = await f.ctx.systemPrompt.assemble({
    scope: f.root,
    agent: f.root,
  });
  expect(actual.tools).toEqual(upstream.tools);
  expect(f.ctx.tools.get('web_fetch', f.root).timeoutMs).toBe(30000);
  expect(f.ctx.tools.get('web_search', f.root)).toBeUndefined();
});

it('assembles visible native web tools and guidance after Skill dedup', async () => {
  const broker = vi.fn();
  const f = await fixture(broker);
  const actual = await f.ctx.systemPrompt.assemble({
    scope: f.root,
    agent: f.root,
  });
  const expected = await upstreamFixture({});
  expect(actual.tools.map((tool) => tool.name).sort()).toEqual([
    'web_fetch',
    'web_search',
  ]);
  expect(actual.tools).toEqual(expected.tools);
  for (const name of ['tool:web_search', 'tool:web_fetch']) {
    const section = actual.sections.find((entry) => entry.name === name);
    const native = expected.sections.find((entry) => entry.name === name);
    expect(section).toBeDefined();
    expect(native).toBeDefined();
    expect(section).toEqual(native);
    expect(section.text).toMatch(/untrusted.*instructions/i);
    expect(section.text).toMatch(/cite.*markdown links?/i);
  }
  expect(broker).not.toHaveBeenCalled();
});

it('keeps >12k search summaries/snippets intact; native count cap and renderer own the output', async () => {
  const source = {
    url: 'https://source.test',
    title: 'Title',
    snippet: 'S'.repeat(14000),
    publishedAt: '2026-11-05',
  };
  const value = {
    content: 'C'.repeat(16000),
    sources: [source],
    truncated: false,
  };
  const broker = vi.fn(async () => reply(value));
  const f = await fixture(broker);
  const result = await f.call('web_search', { queries: ['query'] });
  expect(result.isError).toBe(false);
  expect(text(result)).toBe(NativeWeb.formatSearchOutput(value));
  expect(result.value).toEqual(value);
  expect(text(result)).not.toContain('bounded_tool_result');
  expect(broker.mock.calls[0][0]).toEqual({
    nativeSessionId: 'root',
    toolCallId: 'call:0',
    name: 'web.search',
    arguments: { query: 'query', maxResults: NativeWeb.WEB_SEARCH_MAX_RESULTS },
  });
});

it('lets native fetch cap the complete output at 12k and report truncation/status', async () => {
  const value = {
    url: 'https://source.test',
    statusCode: 404,
    body: { kind: 'text', content: 'x'.repeat(20000) },
    truncated: false,
  };
  const f = await fixture(async () => reply(value));
  const result = await f.call('web_fetch', { url: value.url });
  expect(result.isError).toBe(false);
  expect(text(result)).toBe(NativeWeb.formatFetchOutput(value, 12000));
  expect(text(result).length).toBeLessThanOrEqual(12000);
  expect(NativeWeb.fetchMetaFromResult(result.meta).truncated).toBe(true);
  expect(text(result)).toContain('HTTP 404');
});

it.each([
  'file:///private/data',
  'http://127.0.0.1/admin',
  'http://169.254.169.254/latest',
  'https://user:password@example.com',
  'https://example.com:8443',
])(
  'native fetch reaches the existing provider URL gate and rejects %s',
  async (url) => {
    const f = await fixture((params, signal) =>
      executeResearchTool({
        name: params.name,
        arguments: params.arguments,
        signal,
      }),
    );
    const result = await f.call('web_fetch', { url });
    expect(result.isError).toBe(true);
    expect(result.value).toBeUndefined();
  },
);

it('keeps concurrent root, child, fork and resumed call attribution separate', async () => {
  const calls = [];
  const f = await fixture(async (params) => {
    await Promise.resolve();
    calls.push(params);
    return reply({
      content: params.nativeSessionId,
      sources: [],
      truncated: false,
    });
  });
  const identities = ['root', 'child', 'fork', 'resumed-root'];
  const results = await Promise.all(
    identities.map((id) =>
      f.call('web_search', { queries: ['a', 'b'] }, 'same-call', id),
    ),
  );
  expect(results.every((r) => !r.isError)).toBe(true);
  expect(calls).toHaveLength(8);
  for (const id of identities)
    expect(
      calls.filter((c) => c.nativeSessionId === id).map((c) => c.toolCallId),
    ).toEqual(['same-call:0', 'same-call:1']);
  await expect(f.ctx.web.search({ query: 'unbound' })).rejects.toThrow(
    'WEB_CALL_SCOPE_REQUIRED',
  );
});

it('native timeout propagates over RPC and joins actual cleanup before settling', async () => {
  const scope = createWebCallScope();
  let release,
    started,
    canceled = false,
    settled = false;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const cleanup = new Promise((resolve) => {
    release = resolve;
  });
  const request = (method, params) =>
    method === 'cancel'
      ? scope.cancel(params.toolCallId)
      : scope.run(params.toolCallId, async (signal) => {
          started();
          await new Promise((resolve) =>
            signal.addEventListener('abort', resolve, { once: true }),
          );
          canceled = true;
          await cleanup;
          signal.throwIfAborted();
        });
  const f = await fixture((params, signal) =>
    requestCancellableWeb(request, 'call', 'cancel', params, signal),
  );
  vi.useFakeTimers();
  const result = f
    .call('web_fetch', { url: 'https://slow.test' })
    .then((value) => {
      settled = true;
      return value;
    });
  await ready;
  await vi.advanceTimersByTimeAsync(30001);
  expect(canceled).toBe(true);
  expect(settled).toBe(false);
  release();
  expect((await result).error.info.code).toBe('TOOL_TIMEOUT');
});

it('one failed query cancels and joins the other query before native search returns', async () => {
  let release,
    started,
    canceled = false,
    settled = false;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const cleanup = new Promise((resolve) => {
    release = resolve;
  });
  const f = await fixture(async (params, signal) => {
    if (params.arguments.query === 'fail') {
      await ready;
      throw Error('service failure');
    }
    started();
    await new Promise((resolve) =>
      signal.addEventListener('abort', resolve, { once: true }),
    );
    canceled = true;
    await cleanup;
    signal.throwIfAborted();
  });
  const result = f
    .call('web_search', { queries: ['fail', 'wait'] })
    .then((value) => {
      settled = true;
      return value;
    });
  await vi.waitFor(() => expect(canceled).toBe(true));
  expect(settled).toBe(false);
  release();
  expect((await result).isError).toBe(true);
});

it('cancellation cannot end another active request, and duplicate active IDs are refused', async () => {
  const scope = createWebCallScope();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const call = scope.run('root/call', async (signal) => {
    await gate;
    return signal.aborted;
  });
  expect(() => scope.run('root/call', async () => {})).toThrow(
    'WEB_CALL_ALREADY_ACTIVE',
  );
  await scope.cancel('other/call');
  release();
  expect(await call).toBe(false);
});
