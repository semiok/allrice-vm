import { describe, expect, it } from 'vitest';
import { WireUsageObserver, summarizeAttempts, unknownUsage } from './usage.ts';
import type { ModelAttemptReceipt } from './contract.ts';

const bytes = (value: string) => new TextEncoder().encode(value);
describe('wire usage facts, independent of provider synthesized totals', () => {
  it('meters Anthropic cached input and Gemini reasoning tokens from provider frames', () => {
    const anthropic = new WireUsageObserver('anthropic-messages');
    const gemini = new WireUsageObserver('google-generate-content');
    const frame = (value: object) =>
      bytes('data: ' + JSON.stringify(value) + '\n\n');
    anthropic.push(
      frame({
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 6,
            cache_read_input_tokens: 7,
            cache_creation_input_tokens: 4,
            output_tokens: 1,
          },
        },
      }),
    );
    anthropic.push(
      frame({ type: 'message_delta', usage: { output_tokens: 5 } }),
    );
    expect(anthropic.terminal).toBeNull();
    anthropic.push(frame({ type: 'message_stop' }));
    expect(anthropic.terminal).toBe('completed');
    expect(anthropic.usage).toMatchObject({
      inputTokens: 17,
      outputTokens: 5,
      totalTokens: 22,
      cachedInputTokens: 7,
      usageComplete: true,
    });

    gemini.push(
      frame({
        candidates: [{ finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 9,
          candidatesTokenCount: 2,
          thoughtsTokenCount: 3,
          cachedContentTokenCount: 4,
          totalTokenCount: 14,
        },
      }),
    );
    expect(gemini.terminal).toBe('completed');
    expect(gemini.usage).toMatchObject({
      inputTokens: 9,
      outputTokens: 5,
      totalTokens: 14,
      cachedInputTokens: 4,
      usageComplete: true,
    });
  });

  it('Responses explicit failed frame is a failure fact; Codex done needs an explicit valid status', () => {
    const failed = new WireUsageObserver('openai-responses');
    failed.push(
      bytes(
        'data: {"type":"response.failed","response":{"status":"failed"}}\n\n',
      ),
    );
    expect(failed.terminal).toBe('failed');
    for (const status of [undefined, 'unrecognized', 'in_progress']) {
      const observer = new WireUsageObserver('openai-responses');
      observer.push(
        bytes(
          'data: ' +
            JSON.stringify({ type: 'response.done', response: { status } }) +
            '\n\n',
        ),
      );
      expect(observer.terminal).toBeNull();
      expect(observer.usage).toEqual(unknownUsage());
    }
  });
  it('Responses incomplete keeps real partial counters while completion remains incomplete', () => {
    const observer = new WireUsageObserver('openai-responses');
    const frame =
      'event: response.incomplete\r\ndata: ' +
      JSON.stringify({
        type: 'response.incomplete',
        response: {
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      }) +
      '\r\n\r\n';
    for (let index = 0; index < frame.length; index += 3)
      observer.push(bytes(frame.slice(index, index + 3)));
    expect(observer.terminal).toBe('incomplete');
    expect(observer.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
      cachedInputTokens: null,
      cacheUsageKnown: false,
    });
  });
  it('recognizes a bare CR event delimiter without double-counting a split CRLF', () => {
    const observer = new WireUsageObserver('openai-responses');
    observer.push(bytes('event: response.completed\r'));
    observer.push(
      bytes(
        '\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\r',
      ),
    );
    expect(observer.terminal).toBeNull();
    observer.push(bytes('\r'));
    expect(observer.terminal).toBe('completed');
    expect(observer.usage).toMatchObject({
      inputTokens: 2,
      outputTokens: 1,
      totalTokens: 3,
    });
  });
  it('oversized tool/content frames pass observation without retaining body or inventing missing usage', () => {
    const observer = new WireUsageObserver('openai-responses');
    observer.push(
      bytes(
        'event: response.output_text.delta\ndata: ' +
          JSON.stringify({ text: 'a'.repeat(100_000) }) +
          '\n\n',
      ),
    );
    observer.push(
      bytes(
        'event: response.completed\ndata: ' +
          JSON.stringify({
            type: 'response.completed',
            response: { output: 'b'.repeat(100_000) },
          }) +
          '\n\n',
      ),
    );
    expect(observer.terminal).toBe('completed');
    expect(observer.usage).toEqual(unknownUsage());
  });
  it('keeps observed hosted searches from a cutoff but requires complete output to record zero', () => {
    const observer = new WireUsageObserver('openai-responses', true);
    const frame = (value: object) =>
      bytes('data: ' + JSON.stringify(value) + '\n\n');
    const search = {
      id: 'ws_fixture',
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search' },
    };
    expect(observer.hostedWebSearchCallsObserved).toBeUndefined();
    observer.push(frame({ type: 'response.output_item.done', item: search }));
    expect(observer.hostedWebSearchCallsObserved).toBe(1);
    observer.push(
      frame({ type: 'response.completed', response: { output: [search] } }),
    );
    expect(observer.hostedWebSearchCallsObserved).toBe(1);
    const noSearch = new WireUsageObserver('openai-responses', true);
    noSearch.push(
      frame({ type: 'response.completed', response: { output: [] } }),
    );
    expect(noSearch.hostedWebSearchCallsObserved).toBe(0);
  });
  it('mismatched counters/malformed frames stay unknown; real explicit zero is distinguishable from missing', () => {
    const observer = new WireUsageObserver('openai-chat-completions');
    observer.push(
      bytes(
        'data: invalid\n\ndata: ' +
          JSON.stringify({
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 9 },
          }) +
          '\n\n',
      ),
    );
    expect(observer.usage).toEqual(unknownUsage());
    observer.push(
      bytes(
        'data: ' +
          JSON.stringify({
            usage: {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          }) +
          '\n\n',
      ),
    );
    expect(observer.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      usageComplete: true,
    });
  });
  it('one missing retry usage makes totals unknown while retaining observed cache subtotal', () => {
    const base: ModelAttemptReceipt = {
      id: 'first',
      callId: 'call',
      personId: 'person',
      ownerId: 'owner',
      kind: 'model',
      protocol: 'opaque',
      dispatchObserved: true,
      httpStatus: 429,
      terminal: null,
      outcome: 'closed',
      usage: unknownUsage(),
    };
    const summary = summarizeAttempts([
      base,
      {
        ...base,
        id: 'second',
        httpStatus: 200,
        terminal: 'completed',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          cachedInputTokens: 4,
          usageComplete: true,
          cacheUsageKnown: true,
        },
      },
    ]);
    expect(summary).toEqual({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: 4,
      usageComplete: false,
      cacheUsageKnown: false,
      attemptCount: 2,
      receiptCount: 2,
    });
  });
});
