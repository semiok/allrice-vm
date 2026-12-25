import { createHash } from 'node:crypto';
import type {
  expandAssistantStream,
  chunkHasVisibleText,
} from '@deepseek-ai/dsh-llm';
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import type { ThreadTrajectory } from '@allrice/contracts/thread-diagnostics';
import { redactTrajectoryText, redactTrajectoryValue } from './redact.js';

type Event = ThreadTrajectory['events'][number];
export type ThreadJournalProjection = {
  events: Event[];
  journal: 'available' | 'partial';
};
export type ThreadStreamReader = {
  expand: typeof expandAssistantStream;
  visible: typeof chunkHasVisibleText;
};
export const threadJournalMaxBytes = 8 * 1024 * 1024;
const maxEvents = 12_000;
const windowSize = 384;

const fields = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const timestamp = (value: unknown) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value < 8.64e15
    ? new Date(value).toISOString()
    : null;
const milliseconds = (from: unknown, to: unknown) =>
  typeof from === 'number' &&
  typeof to === 'number' &&
  to >= from &&
  Number.isSafeInteger(to - from)
    ? to - from
    : null;
const errorCode = (value: unknown) =>
  typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(value)
    ? redactTrajectoryText(value, [])
    : null;
function textBlocks(message: unknown) {
  const { content } = fields(message);
  if (!Array.isArray(content)) return [];
  return content.flatMap((item) => {
    const block = fields(item);
    return block.type === 'text' && typeof block.text === 'string'
      ? [block.text]
      : [];
  });
}

export async function readThreadJournal(
  persistence: SessionPersistence,
  address: { nativeSessionId: string; cwd: string },
  focusAt: number,
  signal: AbortSignal,
  stream: ThreadStreamReader,
) {
  const id = address.nativeSessionId as SessionId;
  const stat = await persistence.stat(id, { signal });
  if (
    !stat ||
    stat.formatStatus === 'migration-required' ||
    (stat.sizeBytes ?? Infinity) > threadJournalMaxBytes ||
    (stat.eventCount ?? 0) > maxEvents
  )
    return null;
  const handle = await persistence.open(id, 'read', { signal });
  try {
    if (
      handle.access !== 'read' ||
      handle.header.id !== id ||
      handle.header.cwd !== address.cwd ||
      handle.header.isSeeded ||
      handle.header.parentSession ||
      handle.inheritedEventCount !== 0
    )
      return null;
    const { events } = await handle.read(0, maxEvents + 1, { signal });
    if (events.length > maxEvents) return null;
    signal.throwIfAborted();
    return projectThreadJournal(events, focusAt, stream);
  } finally {
    await handle.close();
  }
}

export function readThreadTrajectoryCommand(
  persistence: SessionPersistence,
  input: unknown,
  signal: AbortSignal,
  stream: ThreadStreamReader,
) {
  const { nativeSessionId, cwd, at, ...extra } = fields(input);
  if (
    typeof nativeSessionId !== 'string' ||
    nativeSessionId.length < 1 ||
    nativeSessionId.length > 256 ||
    typeof cwd !== 'string' ||
    !/^\/work\/employees\/[a-f0-9-]{36}$/i.test(cwd) ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    Object.keys(extra).length
  )
    return null;
  return readThreadJournal(
    persistence,
    { nativeSessionId, cwd },
    at,
    signal,
    stream,
  );
}

export function projectThreadJournal(
  events: readonly SessionEvent[],
  focusAt: number,
  stream: ThreadStreamReader,
): ThreadJournalProjection {
  const prompts = new Set<string>();
  let promptBytes = 0;
  for (const event of events) {
    if (event.type !== 'system/message') continue;
    const blocks = textBlocks(fields(event.data).message);
    for (const text of [...blocks, blocks.join('\n')]) {
      if (!text || prompts.has(text)) continue;
      prompts.add(text);
      promptBytes += Buffer.byteLength(text);
    }
  }
  const withhold = promptBytes > 512_000 || prompts.size > 128;
  const privateText = withhold
    ? []
    : [
        ...new Set(
          [...prompts].flatMap((text) => [
            text,
            JSON.stringify(text).slice(1, -1),
            text.normalize('NFKC').replace(/\s+/g, ' ').trim(),
          ]),
        ),
      ].sort((a, b) => b.length - a.length);
  const redact = (text: string) =>
    withhold ? '[已脱敏]' : redactTrajectoryText(text, privateText);
  const summary = (data: unknown) =>
    withhold ? '[已脱敏]' : redactTrajectoryValue(data, privateText);
  const anchor = events.findIndex((event) => event.time >= focusAt);
  const end =
    anchor === -1
      ? events.length
      : Math.min(events.length, Math.max(windowSize, anchor + 64));
  const start = Math.max(0, end - windowSize);
  let partial = withhold || start > 0 || end < events.length;
  const result: Event[] = [];
  const toolCalls = new Map<string, number>();
  let turnStart: number | undefined;
  let stepStart: number | undefined;
  let requestedAt: number | undefined;
  for (const event of events.slice(start, end)) {
    const data = fields(event.data);
    const at = timestamp(event.time);
    const push = (
      lane: Event['lane'],
      kind: string,
      rest: Partial<Event> = {},
    ) =>
      result.push({
        lane,
        kind,
        at,
        durationMs: null,
        code: null,
        ...rest,
        text: rest.text?.slice(0, 2_000) ?? null,
      });
    switch (event.type) {
      case 'turn/start':
        turnStart = event.time;
        stepStart = undefined;
        requestedAt = undefined;
        push('model', 'turn/start');
        break;
      case 'turn/end':
        push('model', 'turn/end', {
          durationMs: milliseconds(turnStart, event.time),
        });
        turnStart = undefined;
        break;
      case 'step/start':
        stepStart = event.time;
        requestedAt = undefined;
        break;
      case 'step/end':
        stepStart = undefined;
        requestedAt = undefined;
        break;
      case 'system/message': {
        const text = textBlocks(data.message).join('\n');
        if (text)
          push('prepare', 'system/message', {
            prompt: {
              bytes: Buffer.byteLength(text),
              fingerprint: createHash('sha256')
                .update(text)
                .digest('hex')
                .slice(0, 12),
            },
          });
        break;
      }
      case 'user/message':
        if (fields(data.source).kind === 'user') {
          const text = textBlocks(event.data).join('\n');
          if (text) push('input', 'user/message', { text: redact(text) });
        }
        break;
      case 'request/header':
        requestedAt = event.time;
        push('model', 'request/header');
        break;
      case 'assistant/message':
      case 'assistant/attempt': {
        const records = data.stream;
        let firstText: number | undefined;
        let finish: number | undefined;
        let code: string | null = null;
        let failure: string | null = null;
        if (Array.isArray(records)) {
          const estimated = records.reduce((n, record) => {
            const { dt } = fields(record);
            return n + (Array.isArray(dt) ? dt.length + 1 : 1);
          }, 0);
          if (estimated <= 20_000) {
            try {
              for (const { time, chunk } of stream.expand(records)) {
                if (stream.visible(chunk)) firstText ??= time;
                if (chunk.type === 'finish') {
                  finish = time;
                  const reason = fields(chunk.reason);
                  const error = fields(reason.failure);
                  code = errorCode(error.code);
                  if (typeof error.message === 'string')
                    failure = redact(error.message);
                }
              }
            } catch {
              partial = true;
            }
          } else partial = true;
        }
        const attemptStart = requestedAt ?? stepStart;
        if (firstText !== undefined)
          push('model', 'assistant/first-text', {
            at: timestamp(firstText),
            durationMs: milliseconds(attemptStart, firstText),
          });
        const text = textBlocks(data.message).join('\n');
        push('model', event.type, {
          text: text ? redact(text) : failure,
          durationMs: milliseconds(attemptStart, finish ?? event.time),
          code,
        });
        requestedAt = undefined;
        stepStart = undefined;
        break;
      }
      case 'tool/call':
        if (typeof data.callId === 'string')
          toolCalls.set(data.callId, event.time);
        push('tool', 'tool/call', {
          text: [
            typeof data.name === 'string' ? redact(data.name) : '',
            summary(data.arguments),
          ]
            .filter(Boolean)
            .join('\n'),
        });
        break;
      case 'tool/result': {
        const message = fields(data.message);
        const error = fields(data.error);
        const key = message.toolCallId;
        push('tool', 'tool/result', {
          text:
            textBlocks(message)
              .map((value) => summary(value))
              .join('\n')
              .slice(0, 2_000) || null,
          code:
            errorCode(error.code) ??
            (message.isError === true ? 'TOOL_ERROR' : null),
          durationMs: milliseconds(
            typeof key === 'string' ? toolCalls.get(key) : undefined,
            event.time,
          ),
        });
        break;
      }
    }
  }
  const kept: Event[] = [];
  let bytes = 0;
  for (const event of result.slice(-512).reverse()) {
    bytes += Buffer.byteLength(JSON.stringify(event));
    if (bytes > 512 * 1024) break;
    kept.push(event);
  }
  return {
    events: kept.reverse(),
    journal: partial || result.length > kept.length ? 'partial' : 'available',
  };
}
