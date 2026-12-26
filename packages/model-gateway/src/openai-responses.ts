import { promisify } from 'node:util';
import { zstdCompress, zstdDecompress } from 'node:zlib';
import { channel } from 'node:diagnostics_channel';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import {
  ModelGatewayError,
  type GatewayFetchClassification,
} from './contract.ts';
import { maxModelInputBytes } from './turn/wire.ts';

export const OPENAI_RESPONSES_BASE_URL = 'https://api.openai.com/v1';
export const OPENAI_RESPONSES_URL = OPENAI_RESPONSES_BASE_URL + '/responses';

export function classifyOpenAiResponses(
  input: RequestInfo | URL,
  init?: RequestInit,
): GatewayFetchClassification | null {
  const request = input instanceof Request ? input : undefined;
  return (init?.method ?? request?.method)?.toUpperCase() === 'POST' &&
    URL.parse(request?.url ?? String(input))?.href === OPENAI_RESPONSES_URL
    ? { kind: 'model', protocol: 'openai-responses' }
    : null;
}

const maxPayloadBytes = 32 * 1024 * 1024;
const compressModelBody = promisify(zstdCompress);
const decompressModelBody = promisify(zstdDecompress);
const maxEventBytes = 1024 * 1024;
const maxCitations = 128;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const allowedInputTypes = new Set([
  'message',
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
]);
const messageRoles = new Set(['user', 'assistant', 'system', 'developer']);
const reasoningEfforts = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function isNeutralContent(value: unknown, assistant = false): boolean {
  if (typeof value === 'string') return true;
  return (
    Array.isArray(value) &&
    value.every((entry: unknown) => {
      const part = record(entry);
      if (assistant)
        return part.type === 'output_text' && typeof part.text === 'string';
      if (part.type === 'input_text') return typeof part.text === 'string';
      return (
        part.type === 'input_image' &&
        !('file_id' in part) &&
        typeof part.image_url === 'string' &&
        part.image_url.startsWith('data:image/')
      );
    })
  );
}

function localResponsesTools(value: unknown, hideManagedSearch: boolean) {
  if (
    !Array.isArray(value) ||
    value.some((tool) => {
      const definition = record(tool);
      return (
        !['function', 'custom'].includes(String(definition.type)) ||
        typeof definition.name !== 'string' ||
        !definition.name
      );
    })
  )
    throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
  return hideManagedSearch
    ? value.filter((tool) => record(tool).name !== 'web_search')
    : value;
}

export async function readModelJsonRequest(
  request: Request,
  allowZstd = false,
) {
  const encoding = request.headers.get('content-encoding');
  if (
    !request.body ||
    !/^application\/json(?:\s*;|$)/i.test(
      request.headers.get('content-type') ?? '',
    ) ||
    (encoding !== null && !(allowZstd && encoding === 'zstd'))
  )
    throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
  const chunks: Uint8Array[] = [];
  const reader = request.body.getReader();
  let size = 0;
  try {
    for (;;) {
      request.signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPayloadBytes)
        throw new ModelGatewayError('INPUT_TOO_LARGE');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  request.signal.throwIfAborted();
  let payload: Record<string, unknown>;
  try {
    const bytes = Buffer.concat(chunks, size);
    const json =
      encoding === 'zstd'
        ? await decompressModelBody(bytes, { maxOutputLength: maxPayloadBytes })
        : bytes;
    payload = record(JSON.parse(json.toString('utf8')));
  } catch {
    throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
  }
  request.signal.throwIfAborted();
  return payload;
}

const modelRequestFields = {
  'openai-chat-completions': [
    'model',
    'messages',
    'stream',
    'stream_options',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'max_tokens',
    'max_completion_tokens',
    'temperature',
    'top_p',
    'frequency_penalty',
    'presence_penalty',
    'stop',
    'response_format',
    'logprobs',
    'top_logprobs',
    'seed',
    'store',
    'reasoning_effort',
    'thinking',
    'enable_thinking',
    'thinking_budget',
    'prompt_cache_key',
    'prompt_cache_retention',
  ],
  'anthropic-messages': [
    'model',
    'messages',
    'system',
    'max_tokens',
    'stream',
    'stop_sequences',
    'temperature',
    'top_p',
    'top_k',
    'tools',
    'tool_choice',
    'thinking',
    'output_config',
  ],
  'google-generate-content': [
    'contents',
    'systemInstruction',
    'generationConfig',
    'tools',
    'toolConfig',
    'safetySettings',
  ],
  'openai-responses': [
    'model',
    'input',
    'instructions',
    'stream',
    'store',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'max_output_tokens',
    'temperature',
    'top_p',
    'text',
    'reasoning',
    'include',
    'prompt_cache_key',
    'prompt_cache_retention',
    'prompt_cache_options',
    'service_tier',
  ],
} as const;

/** Rebuild the API envelope from the supported wire fields. SDK extensions
 * such as dsh_session_log never belong to this boundary. */
export async function replaceModelJsonRequest(
  request: Request,
  payload: Record<string, unknown>,
  protocol: keyof typeof modelRequestFields,
  visualInput = false,
) {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  const allowed = Object.fromEntries(
    modelRequestFields[protocol]
      .filter((key) => Object.hasOwn(payload, key))
      .map((key) => [key, payload[key]]),
  );
  const json = JSON.stringify(allowed);
  if (visualInput && Buffer.byteLength(json) > maxModelInputBytes)
    throw new ModelGatewayError('REFERENCE_VISUAL_LIMIT');
  // Preserve the native Codex SSE encoding after projecting the JSON body.
  const body =
    headers.get('content-encoding') === 'zstd'
      ? new Uint8Array(await compressModelBody(json))
      : json;
  request.signal.throwIfAborted();
  return new Request(request.url, {
    method: request.method,
    headers,
    signal: request.signal,
    redirect: request.redirect,
    body,
  });
}

/** Every host API attempt uses stateless, provider-neutral history. The SDK
 * can supply local function calls/results, but cannot supply hosted state. */
export async function prepareOpenAiResponsesRequest(
  request: Request,
  model: string,
  hostedSearch: boolean,
  deepSeek = false,
  managedHostedSearch = hostedSearch,
  visualInput = false,
  expectedEffort?: string,
): Promise<Request> {
  const payload = await readModelJsonRequest(request);
  if (
    payload.model !== model ||
    payload.stream !== true ||
    payload.store !== false ||
    'previous_response_id' in payload ||
    'conversation' in payload ||
    !Array.isArray(payload.input) ||
    (payload.tools !== undefined && !Array.isArray(payload.tools))
  )
    throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
  // The account Host exposes its managed function to Codex. The official Sol
  // route owns its hosted search and withholds that function during all turns.
  const officialSol =
    managedHostedSearch && !deepSeek && model === ACCOUNT_OPENAI_SOL_HIGH.model;
  const tools = localResponsesTools(payload.tools ?? [], officialSol);
  const calls = new Map<string, string>();
  const reasoning = record(payload.reasoning);
  const expectedWireEffort =
    !deepSeek && expectedEffort === 'off' ? 'none' : expectedEffort;
  const input = payload.input;
  let hasEffortUpdate = false;
  let finalEffort: string | undefined;
  payload.input = input.flatMap((value: unknown, index) => {
    const item = record(value);
    const type = item.type ?? 'message';
    if (type === 'configuration_update') {
      const update = record(item.reasoning);
      const effort = update.effort;
      if (
        deepSeek ||
        expectedWireEffort === undefined ||
        Object.keys(item).length !== 2 ||
        Object.keys(update).length !== 1 ||
        typeof effort !== 'string' ||
        !reasoningEfforts.has(effort)
      )
        throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
      // Earlier tool steps can carry their own update. Only the update at
      // the end can select the effort for this stateless request.
      hasEffortUpdate = true;
      if (index === input.length - 1) finalEffort = effort;
      return [];
    }
    // RC.4's native Responses adapter sends tool definitions in transcript
    // order. Apply the same local-only policy as on top-level declarations.
    if (type === 'additional_tools' && !deepSeek && item.role === 'developer') {
      const definitions = localResponsesTools(item.tools, officialSol);
      return definitions.length
        ? [{ type, role: 'developer', tools: definitions }]
        : [];
    }
    if (
      typeof type !== 'string' ||
      !allowedInputTypes.has(type) ||
      (type === 'message' &&
        (!messageRoles.has(String(item.role)) ||
          !isNeutralContent(item.content, item.role === 'assistant')))
    )
      throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
    if (type === 'message' && item.role === 'assistant') {
      // EasyInputMessage accepts plain assistant text without an output item id.
      return [
        {
          role: 'assistant',
          content: Array.isArray(item.content)
            ? item.content.map((part: { text: string }) => part.text).join('')
            : item.content,
        },
      ];
    }
    if (type !== 'message') {
      if (typeof item.call_id !== 'string' || !item.call_id)
        throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
      const result = type.endsWith('_output');
      if (result) {
        if (
          calls.get(item.call_id) + '_output' !== type ||
          !isNeutralContent(item.output)
        )
          throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
      } else {
        calls.set(item.call_id, type);
      }
    }
    // Native function results correlate through call_id in this input. No
    // provider item identifiers are needed when replaying neutral history.
    delete item.id;
    return [item];
  });
  if (hasEffortUpdate) {
    if (
      finalEffort === undefined ||
      finalEffort !== expectedWireEffort ||
      (reasoning.effort !== 'medium' && reasoning.effort !== expectedWireEffort)
    )
      throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
    payload.reasoning = { ...reasoning, effort: finalEffort };
  } else if (
    !deepSeek &&
    expectedWireEffort !== undefined &&
    reasoning.effort !== expectedWireEffort
  ) {
    throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
  }
  if (hostedSearch) payload.tools = [...tools, { type: 'web_search' }];
  else if (officialSol && payload.tools !== undefined) payload.tools = tools;
  if (deepSeek) {
    // DeepSeek Responses is stateless and does not accept SDK cache and
    // encrypted replay extensions. Plain tool continuation needs no reasoning.
    for (const field of [
      'include',
      'prompt_cache_key',
      'prompt_cache_retention',
      'prompt_cache_options',
      'service_tier',
    ])
      delete payload[field];
    payload.reasoning = { effort: 'none' };
  }
  return replaceModelJsonRequest(
    request,
    payload,
    'openai-responses',
    visualInput,
  );
}

type Citation = Readonly<{ start: number; end: number; url: string }>;
const index = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function readCitation(value: unknown): Citation | undefined {
  const { type, start_index: start, end_index: end, url } = record(value);
  if (
    type !== 'url_citation' ||
    !index(start) ||
    !index(end) ||
    end < start ||
    end >= maxEventBytes ||
    typeof url !== 'string' ||
    url.length > 2048 ||
    Array.from(url).some(
      (char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127,
    )
  )
    return;
  const parsed = URL.parse(url);
  if (
    !parsed ||
    !['https:', 'http:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  )
    return;
  return {
    start,
    end,
    url: parsed.href.replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29')),
  };
}

function linkText(
  text: string,
  candidates: readonly Citation[],
  limit: number,
) {
  // Responses documents end_index as the last included character.
  const chars = Array.from(text);
  const unique = new Map<string, Citation>();
  for (const citation of candidates) {
    if (citation.end < chars.length)
      unique.set(
        JSON.stringify([citation.start, citation.end, citation.url]),
        citation,
      );
  }
  let tail = chars.length;
  let output = '';
  const citations = [...unique.values()].slice(0, limit);
  for (const { end, url } of citations.sort((a, b) => b.end - a.end)) {
    output = ` [来源](${url})` + chars.slice(end + 1, tail).join('') + output;
    tail = end + 1;
  }
  return {
    text: chars.slice(0, tail).join('') + output,
    count: citations.length,
  };
}

const emptyBytes = Buffer.alloc(0);
type SseFrame = { bytes: Buffer; inspect: boolean; completesCrlf?: true };

/** Scan each byte once, keeping at most one partial frame. Larger records
 * stream through in order, even when a transport read contains many records. */
class ResponsesSseFrames {
  private partial = emptyBytes;
  private size = 0;
  private afterCR = false;
  private lineEnded = false;
  private oversized = false;

  *push(input: Buffer, eof: boolean): Generator<SseFrame | undefined> {
    let start = 0;
    let checkpoint = 16 * 1024;
    for (let offset = 0; offset < input.length;) {
      if (offset >= checkpoint) {
        // A single large record also needs to give the caller a yield point.
        yield this.keep(input.subarray(start, offset), false);
        start = offset;
        checkpoint = offset + 16 * 1024;
      }
      const byte = input[offset++];
      const continuation = this.afterCR && byte === 10;
      this.afterCR = false;
      if (continuation) {
        if (!this.lineEnded) {
          // The preceding frame was already complete at CR. Keep its LF out
          // of the next frame, whose citation or delta may be rewritten.
          start = offset;
          yield {
            bytes: input.subarray(offset - 1, offset),
            inspect: false,
            completesCrlf: true,
          };
        }
        continue;
      }
      if (byte === 13) {
        // CR already ends the line. A following LF belongs to that ending,
        // even across a read boundary, and must never count as a blank line.
        if (input[offset] === 10) offset++;
        else this.afterCR = offset === input.length;
      } else if (byte !== 10) {
        this.lineEnded = false;
        continue;
      }
      this.lineEnded = !this.lineEnded;
      if (this.lineEnded) continue;
      const inspect =
        !this.oversized && this.size + offset - start <= maxEventBytes;
      this.oversized = false;
      const bytes = this.take(input.subarray(start, offset));
      start = offset;
      if (bytes.length) yield { bytes, inspect };
    }
    // Consecutive short reads may never reach the per-read byte checkpoint.
    // Check time between reads even when we have no complete event to emit.
    yield this.keep(input.subarray(start), eof);
  }

  private keep(bytes: Buffer, eof: boolean): SseFrame | undefined {
    const size = this.size + bytes.length;
    if (size === 0) return;
    if (eof || this.oversized || size > maxEventBytes) {
      this.oversized = true;
      return { bytes: this.take(bytes), inspect: false };
    }
    if (this.partial.length < size) {
      const buffer = Buffer.allocUnsafe(
        Math.min(maxEventBytes, Math.max(size, 256, this.partial.length * 2)),
      );
      this.partial.copy(buffer, 0, 0, this.size);
      this.partial = buffer;
    }
    bytes.copy(this.partial, this.size);
    this.size = size;
  }

  private take(suffix: Buffer): Buffer {
    if (!this.size) return suffix;
    const prefix = this.partial.subarray(0, this.size);
    this.partial = emptyBytes;
    this.size = 0;
    return suffix.length ? Buffer.concat([prefix, suffix]) : prefix;
  }
}

function readSseFrame(bytes: Buffer, decoder: TextDecoder) {
  try {
    const data: string[] = [];
    const fields: string[] = [];
    for (const line of decoder.decode(bytes).split(/\r\n|[\r\n]/)) {
      if (line.startsWith('data:')) data.push(line.slice(5));
      else if (line) fields.push(line);
    }
    // Strip only the SSE field separator space from each data line.
    const event = record(
      JSON.parse(data.map((line) => line.replace(/^ /, '')).join('\n')),
    );
    return { event, fields, singleDataLine: data.length === 1 };
  } catch {
    // Let the native SDK handle malformed or non-JSON event data.
    return;
  }
}

function writeSseFrame(fields: string[], event: Record<string, unknown>) {
  return Buffer.from(
    [...fields, 'data: ' + JSON.stringify(event), '', ''].join('\n'),
  );
}

/** Only message text on output_item.done is projected into a DSH block. */
class OpenAiCitationProjection {
  private count = 0;
  private rendered = 0;
  private citations = new Map<string, Map<number, Citation[]>>();

  private add(itemId: unknown, part: unknown, values: readonly unknown[]) {
    if (
      typeof itemId !== 'string' ||
      !itemId ||
      itemId.length > 256 ||
      !index(part) ||
      part >= maxCitations
    )
      return;
    for (const value of values.slice(0, maxCitations)) {
      if (this.count >= maxCitations) break;
      const citation = readCitation(value);
      if (!citation) continue;
      let parts = this.citations.get(itemId);
      if (!parts) this.citations.set(itemId, (parts = new Map()));
      let citations = parts.get(part);
      if (!citations) parts.set(part, (citations = []));
      if (
        citations.some(
          ({ start, end, url }) =>
            start === citation.start &&
            end === citation.end &&
            url === citation.url,
        )
      )
        continue;
      citations.push(citation);
      this.count++;
    }
  }

  project(
    frame: Buffer,
    { event, fields }: NonNullable<ReturnType<typeof readSseFrame>>,
  ): Buffer {
    if (event.type === 'response.output_text.annotation.added') {
      this.add(event.item_id, event.content_index, [event.annotation]);
      return frame;
    }
    if (event.type === 'response.content_part.done') {
      const part = record(event.part);
      if (part.type === 'output_text' && Array.isArray(part.annotations))
        this.add(event.item_id, event.content_index, part.annotations);
      return frame;
    }
    if (event.type !== 'response.output_item.done') return frame;
    const item = record(event.item);
    if (
      item.type !== 'message' ||
      item.role !== 'assistant' ||
      typeof item.id !== 'string' ||
      !Array.isArray(item.content)
    )
      return frame;
    const pending = this.citations.get(item.id);
    let changed = false;
    const content = item.content.map((value: unknown, partIndex: number) => {
      const part = record(value);
      if (part.type !== 'output_text' || typeof part.text !== 'string')
        return value;
      const final = Array.isArray(part.annotations)
        ? part.annotations.slice(0, maxCitations).flatMap((value: unknown) => {
            const citation = readCitation(value);
            return citation ? [citation] : [];
          })
        : [];
      const candidates = [...final, ...(pending?.get(partIndex) ?? [])];
      if (!candidates.length || this.rendered === maxCitations) return value;
      const linked = linkText(
        part.text,
        candidates,
        maxCitations - this.rendered,
      );
      if (!linked.count) return value;
      this.rendered += linked.count;
      changed = true;
      return { ...part, text: linked.text };
    });
    this.citations.delete(item.id);
    for (const citations of pending?.values() ?? [])
      this.count -= citations.length;
    if (!changed) return frame;
    event.item = { ...item, content };
    return writeSseFrame(fields, event);
  }
}

const maxArgumentBatchBytes = 4 * 1024;
// JSON can encode one argument byte as a six-character Unicode escape.
const maxArgumentFrameBytes = 6 * maxArgumentBatchBytes + 1024;
const maxArgumentWaitMs = 16;
const responsesBurstBudgetMs = 6;
const responsesSseTiming = channel('allrice:model-gateway:responses-sse');
let responsesTurn: { deadline: number; ready: Promise<void> } | undefined;

function responsesYield(now: number) {
  if (responsesTurn)
    return now >= responsesTurn.deadline ? responsesTurn : undefined;
  // All concurrent Responses streams share the same turn budget.
  responsesTurn = {
    deadline: now + responsesBurstBudgetMs,
    ready: new Promise<void>((resolve) =>
      setImmediate(() => {
        responsesTurn = undefined;
        resolve();
      }),
    ),
  };
}

const deltaFields = new Set([
  'type',
  'delta',
  'item_id',
  'output_index',
  'response_id',
  'sequence_number',
  'obfuscation',
]);

function argumentDelta(frame: NonNullable<ReturnType<typeof readSseFrame>>) {
  const { event, fields, singleDataLine } = frame;
  const {
    type,
    delta,
    item_id,
    output_index,
    response_id,
    sequence_number,
    obfuscation,
  } = event;
  if (
    (type !== 'response.function_call_arguments.delta' &&
      type !== 'response.custom_tool_call_input.delta') ||
    typeof delta !== 'string' ||
    delta.length === 0 ||
    typeof item_id !== 'string' ||
    item_id.length === 0 ||
    !index(output_index) ||
    (response_id !== undefined &&
      (typeof response_id !== 'string' || !response_id)) ||
    (sequence_number !== undefined && !index(sequence_number)) ||
    (obfuscation !== undefined && typeof obfuscation !== 'string') ||
    !singleDataLine ||
    fields.length > 1 ||
    (fields.length === 1 &&
      fields[0] !== `event: ${type}` &&
      fields[0] !== `event:${type}`) ||
    Object.keys(event).some((field) => !deltaFields.has(field))
  )
    return;
  // The standard deltas omit response_id. Such events are scoped to this
  // physical stream, and every response lifecycle event is a batch boundary.
  return {
    type,
    delta,
    item_id,
    output_index,
    response_id,
    sequence_number,
    obfuscation,
  };
}

type ArgumentBatch = {
  last: NonNullable<ReturnType<typeof argumentDelta>>;
  original: Buffer;
  fields: string[];
  parts: string[];
  bytes: number;
  deadline: number;
};

type WireRead = Promise<ReadableStreamReadResult<Uint8Array>>;

async function readBefore(read: WireRead, deadline: number) {
  let timer: NodeJS.Timeout | number | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Pull only on SDK demand. A timed flush can leave one raw read in flight,
 * which the next pull reuses. The caller owns observation and physical close. */
export async function* projectOpenAiResponsesSse(
  read: () => WireRead,
  signal: AbortSignal,
  hostedSearch: boolean,
  ids?: { nativeCallId: string; attemptId: string },
): AsyncGenerator<Uint8Array, void> {
  const framing = new ResponsesSseFrames();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const citations = hostedSearch ? new OpenAiCitationProjection() : undefined;
  const stats =
    ids && responsesSseTiming.hasSubscribers
      ? {
          inputDeltas: 0,
          outputDeltas: 0,
          argumentBytes: 0,
          yields: 0,
          maxLoopLagMs: 0,
        }
      : undefined;
  let firstDelta = true;
  let batch: ArgumentBatch | undefined;
  let pending: WireRead | undefined;
  function flush(value: ArgumentBatch) {
    batch = undefined;
    if (stats) stats.outputDeltas++;
    return value.parts.length === 1
      ? value.original
      : writeSseFrame(value.fields, {
          // Keep the last sequence number and optional padding on this in-process stream.
          ...value.last,
          delta: value.parts.join(''),
        });
  }
  try {
    for (;;) {
      signal.throwIfAborted();
      let result: ReadableStreamReadResult<Uint8Array> | undefined;
      try {
        pending ??= read();
        result = batch
          ? await readBefore(pending, batch.deadline)
          : await pending;
      } catch (error) {
        signal.throwIfAborted();
        if (batch) yield flush(batch);
        throw error;
      }
      signal.throwIfAborted();
      if (!result) {
        if (batch) yield flush(batch);
        continue;
      }
      pending = undefined;
      const input = result.done
        ? emptyBytes
        : Buffer.from(
            result.value.buffer,
            result.value.byteOffset,
            result.value.byteLength,
          );
      for (const frame of framing.push(input, result.done === true)) {
        const turn = responsesYield(performance.now());
        if (turn) {
          await turn.ready;
          if (stats) {
            stats.yields++;
            stats.maxLoopLagMs = Math.max(
              stats.maxLoopLagMs,
              performance.now() - turn.deadline,
            );
          }
        }
        signal.throwIfAborted();
        if (batch && performance.now() >= batch.deadline) yield flush(batch);
        signal.throwIfAborted();
        if (!frame) continue;
        if (frame.completesCrlf) {
          if (!batch) yield frame.bytes;
          else if (batch.parts.length === 1)
            batch.original = Buffer.concat([batch.original, frame.bytes]);
          continue;
        }
        const parsed =
          frame.inspect &&
          (citations || stats || frame.bytes.length <= maxArgumentFrameBytes)
            ? readSseFrame(frame.bytes, decoder)
            : undefined;
        const delta = parsed && argumentDelta(parsed);
        const bytes = delta ? Buffer.byteLength(delta.delta) : 0;
        const batchable =
          delta &&
          bytes < maxArgumentBatchBytes &&
          frame.bytes.length <= maxArgumentFrameBytes;
        if (stats && delta) {
          stats.inputDeltas++;
          stats.argumentBytes += bytes;
        }
        if (
          batch &&
          (!batchable ||
            batch.last.type !== delta.type ||
            batch.last.item_id !== delta.item_id ||
            batch.last.output_index !== delta.output_index ||
            batch.last.response_id !== delta.response_id ||
            (batch.last.sequence_number === undefined
              ? delta.sequence_number !== undefined
              : delta.sequence_number !== batch.last.sequence_number + 1) ||
            batch.fields[0] !== parsed?.fields[0] ||
            batch.bytes + bytes > maxArgumentBatchBytes)
        )
          yield flush(batch);
        signal.throwIfAborted();
        if (!batchable || firstDelta) {
          if (delta) {
            firstDelta = false;
            if (stats) stats.outputDeltas++;
          }
          yield citations && parsed
            ? citations.project(frame.bytes, parsed)
            : frame.bytes;
          continue;
        }
        if (batch) {
          batch.parts.push(delta.delta);
          batch.bytes += bytes;
          batch.last = delta;
          if (batch.bytes === maxArgumentBatchBytes) yield flush(batch);
        } else {
          batch = {
            last: delta,
            original: Buffer.from(frame.bytes),
            fields: parsed!.fields,
            parts: [delta.delta],
            bytes,
            deadline: performance.now() + maxArgumentWaitMs,
          };
        }
      }
      if (result.done) {
        signal.throwIfAborted();
        if (batch) yield flush(batch);
        return;
      }
    }
  } finally {
    if (
      stats &&
      (stats.argumentBytes >= maxArgumentBatchBytes ||
        stats.inputDeltas > stats.outputDeltas)
    )
      responsesSseTiming.publish({ ...ids, ...stats });
  }
}
