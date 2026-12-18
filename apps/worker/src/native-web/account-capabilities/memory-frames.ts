import type { PersonalMemoryFrame } from '@allrice/contracts';
import { createHash } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import {
  accountDisclosurePolicy,
  accountHistoryRecord,
  isNativeCompactionRecord,
  repeatedAccountTool,
  accountHistoryCheckpoint,
} from './turn-facts.js';

type Messages = GenerateOptions['messages'];

export const emptyMemoryDigest =
  'sha256:' + createHash('sha256').update('').digest('hex');

export function usesPersonalMemory(digest: string | undefined) {
  return digest !== undefined && digest !== emptyMemoryDigest;
}

export function readPersonalMemoryDigest(record: Record<string, unknown>) {
  if (record.disclosurePolicy !== accountDisclosurePolicy) return undefined;
  const legacy = record.brandMediaGrant;
  const digest =
    record.modelMemoryDigest ??
    (legacy && typeof legacy === 'object' && 'memoryDigest' in legacy
      ? legacy.memoryDigest
      : undefined);
  return typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/u.test(digest)
    ? digest
    : undefined;
}

export function hasPersonalMemoryInput(
  messages: Messages,
  agent: Agent,
  input: string | undefined,
) {
  if (!input) return false;
  if (
    messages.some(
      ({ id, role, source }) =>
        id === input && role === 'user' && source?.kind === 'user',
    )
  )
    return true;
  if (!messages.some(({ source }) => source?.kind === 'compact-checkpoint'))
    return false;
  const checkpoint = accountHistoryCheckpoint(agent.session, input);
  return (
    checkpoint !== undefined &&
    messages.some(
      ({ id, role, source }) =>
        id === checkpoint &&
        role === 'user' &&
        source?.kind === 'compact-checkpoint',
    )
  );
}

export function selectPersonalMemoryFrames(
  request: GenerateOptions,
  allowed: boolean,
  digestFor: (id: string) => string | undefined,
  withheld: Set<string>,
) {
  const memoryFrames: PersonalMemoryFrame[] = [];
  let availableBytes = 14 * 1024;
  // Prefer the newest proved frames when the reference envelope fills.
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]!;
    if (message.role !== 'assistant' || withheld.has(message.id)) continue;
    const digest = digestFor(message.id);
    if (
      digest === undefined
        ? request.purpose !== undefined
        : usesPersonalMemory(digest) && !allowed
    ) {
      withheld.add(message.id);
      continue;
    }
    if (digest === undefined || !usesPersonalMemory(digest)) continue;
    const frame = { messageId: message.id, digest };
    const bytes = Buffer.byteLength(JSON.stringify(frame)) + 1;
    if (memoryFrames.length === 128 || bytes > availableBytes) {
      withheld.add(message.id);
      continue;
    }
    memoryFrames.push(frame);
    availableBytes -= bytes;
  }
  return memoryFrames;
}

function readMemoryHistory(events: readonly SessionEvent[]) {
  const digests = new Map<string, string>();
  const withheld = new Set<string>();
  const sensitive = new Set<number>();
  const safeSummaries = new Map<number, { anchor: number; id: string }>();
  let step:
    | { anchor: number; turn: number; index: number; digest?: string }
    | undefined;
  let compacting: { anchor: number; id: string; clean?: boolean } | undefined;
  let sensitiveReply = false;
  for (const event of events) {
    const plugin = event as { type: string; ignorable?: true; data: unknown };
    if (
      plugin.type === accountHistoryRecord &&
      plugin.ignorable &&
      plugin.data &&
      typeof plugin.data === 'object'
    ) {
      const record = plugin.data as Record<string, unknown>;
      if (
        record.phase === 'assistant' &&
        step &&
        record.anchor === step.anchor
      ) {
        const digest = readPersonalMemoryDigest(record);
        if (digest !== undefined) step.digest = digest;
      }
      if (
        record.phase === 'compaction' &&
        compacting &&
        record.anchor === compacting.anchor
      ) {
        compacting.clean =
          record.disclosurePolicy === accountDisclosurePolicy &&
          Array.isArray(record.protectedKinds) &&
          (record.protectedKinds.includes('personal-memory') ||
            (record.protectedKinds.includes('brand-media') &&
              record.brandMediaCompaction === 1));
      }
    }
    switch (event.type) {
      case 'turn/start':
      case 'turn/end':
        sensitiveReply = false;
        step = undefined;
        break;
      case 'step/start':
        step = {
          anchor: event.seq,
          turn: event.data.turn,
          index: event.data.step,
        };
        break;
      case 'step/end':
        step = undefined;
        break;
      case 'assistant/attempt':
        if (step) step.digest = undefined;
        break;
      case 'assistant/message': {
        const { message, turn, step: index } = event.data;
        const digest =
          step?.turn === turn && step.index === index ? step.digest : undefined;
        if (digest !== undefined) digests.set(message.id, digest);
        sensitiveReply = digest !== emptyMemoryDigest;
        if (sensitiveReply) sensitive.add(event.seq);
        if (step) step.digest = undefined;
        break;
      }
      case 'tool/result':
        if (
          sensitiveReply ||
          event.sourceEventSeqs?.some((seq) => sensitive.has(seq))
        )
          sensitive.add(event.seq);
        break;
      case 'compaction/start':
        compacting = { anchor: event.seq, id: event.data.compactionId };
        break;
      case 'compaction/summary':
        if (
          compacting?.clean &&
          compacting.id === event.data.compactionId &&
          event.data.llmStreamCall === true
        )
          safeSummaries.set(event.seq, compacting);
        break;
      case 'compaction/end':
        compacting = undefined;
        break;
      case 'user/message': {
        const { id, source } = event.data;
        if (source.kind === 'compact-checkpoint') {
          const sources = event.sourceEventSeqs;
          const summary =
            sources?.[1] === undefined
              ? undefined
              : safeSummaries.get(sources[1]);
          if (
            !isNativeCompactionRecord(event) ||
            !sources ||
            (!(
              summary?.anchor === sources[0] &&
              summary?.id === source.compactionId
            ) &&
              sources.some((seq) => sensitive.has(seq)))
          ) {
            withheld.add(id);
            sensitive.add(event.seq);
          }
        } else if (sensitiveReply && repeatedAccountTool(event.data)) {
          sensitive.add(event.seq);
        }
        break;
      }
    }
  }
  return { digests, withheld };
}

export function projectPersonalMemoryHistory(
  request: GenerateOptions,
  events: readonly SessionEvent[] | undefined,
  acceptsMemory: boolean,
) {
  const { digests, withheld } = events
    ? readMemoryHistory(events)
    : { digests: new Map<string, string>(), withheld: new Set<string>() };
  if (!events && request.purpose === 'compaction')
    for (const message of request.messages)
      if (message.id && message.source?.kind === 'compact-checkpoint')
        withheld.add(message.id);
  const memoryFrames = selectPersonalMemoryFrames(
    request,
    acceptsMemory,
    (id) => digests.get(id),
    withheld,
  );
  return {
    memoryFrames,
    request: omitHistoryFrames(request, withheld),
  };
}

/** IDs are scoped to the owning assistant, including reused provider call IDs. */
export function omitHistoryFrames(
  request: GenerateOptions,
  withheld: ReadonlySet<string>,
) {
  if (!withheld.size) return request;
  const calls = new Set<string>();
  const reminders = new Set<string>();
  const messages = request.messages.filter((message) => {
    const remove = message.id !== undefined && withheld.has(message.id);
    if (message.role === 'assistant') {
      calls.clear();
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue;
        if (remove) {
          calls.add(block.id);
          reminders.add(block.name);
        } else {
          reminders.delete(block.name);
        }
      }
    }
    return (
      !remove &&
      !(message.role === 'tool' && calls.has(message.toolCallId)) &&
      !reminders.has(repeatedAccountTool(message) ?? '')
    );
  });
  return messages.length === request.messages.length
    ? request
    : { ...request, messages };
}
