import { readAccountHistoryRecord } from '../team-history.js';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { z as Zod } from 'zod';
import {
  accountMcpDispatchRecord,
  accountMcpHistoryLimit,
  accountMcpPinKey,
  accountMcpToolRecord,
  accountMcpWire,
  isAccountMcpTool,
  type AccountMcpPin,
  type AccountMcpResultRecord,
} from './wire.js';

export function mcpDispatchSchema(z: typeof Zod) {
  return z.strictObject({
    anchor: z.int().nonnegative(),
    kind: z.enum(['assistant', 'compaction']),
    pins: z.array(accountMcpWire(z).pin).max(accountMcpHistoryLimit),
  });
}

export type McpModelDispatch = Zod.infer<ReturnType<typeof mcpDispatchSchema>>;
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [accountMcpDispatchRecord]: McpModelDispatch;
    [accountMcpToolRecord]: AccountMcpResultRecord;
  }
}

type PinSet = readonly AccountMcpPin[] | 'unconfirmed';
const noPins: PinSet = Object.freeze([]);

function merge(left: PinSet, right: PinSet): PinSet {
  if (left === 'unconfirmed' || right === 'unconfirmed') return 'unconfirmed';
  if (!left.length) return right;
  if (!right.length || left === right) return left;
  const pins = [
    ...new Map(
      [...left, ...right].map((pin) => [accountMcpPinKey(pin), pin]),
    ).values(),
  ];
  return pins.length > accountMcpHistoryLimit ? 'unconfirmed' : pins;
}

/** Read the native call/result pairs and exact model-dispatch anchors. A
 * restored result without its pin remains protected, including in checkpoints. */
export function scanMcpHistory(events: readonly SessionEvent[], z: typeof Zod) {
  const messages = new Map<string, PinSet>();
  const bySequence = new Map<number, PinSet>();
  const callNames = new Map<string, string>();
  const calls = new Map<number, { id: string; name: string }>();
  const receipts = new Map<number, AccountMcpResultRecord>();
  const receiptSchema = accountMcpWire(z).record;
  const byAnchor = new Map<number, PinSet>();
  const dispatch = mcpDispatchSchema(z);
  let step = -1;
  let compaction = -1;
  let relevant = false;
  // In a journal predating the dispatch stamp, a later assistant reply may
  // quote an admitted result. Err toward protecting the earlier context.
  let previousMcp: PinSet = noPins;
  for (const event of events) {
    if ((event.type as string) === accountMcpDispatchRecord) {
      const stamp = dispatch.safeParse(event.data);
      if (stamp.success) {
        const { anchor, kind, pins } = stamp.data;
        if (anchor === (kind === 'assistant' ? step : compaction))
          byAnchor.set(anchor, pins);
      }
      continue;
    }
    if ((event.type as string) === accountMcpToolRecord) {
      const parsed = receiptSchema.safeParse(event.data);
      if (parsed.success) {
        const receipt = parsed.data;
        const call = calls.get(receipt.sequence);
        if (call?.id === receipt.callId && call.name === receipt.name)
          receipts.set(receipt.sequence, receipt);
      }
      continue;
    }
    const relay = readAccountHistoryRecord(event);
    if (relay?.phase === 'relay') {
      const proof = z
        .object({
          mcpHistory: z
            .array(accountMcpWire(z).pin)
            .max(accountMcpHistoryLimit)
            .optional(),
        })
        .safeParse(relay.modelDisclosure);
      const pins = proof.data?.mcpHistory;
      if (pins?.length) {
        bySequence.set(relay.anchor, pins);
        messages.set(relay.messageId, pins);
        relevant = true;
      }
    }
    const inherited =
      event.sourceEventSeqs?.reduce<PinSet>(
        (pins, seq) => merge(pins, bySequence.get(seq) ?? noPins),
        noPins,
      ) ?? noPins;
    let pin: PinSet = inherited;
    let messageId: string | undefined;
    if (event.type === 'step/start') step = event.seq;
    if (event.type === 'compaction/start') compaction = event.seq;
    if (event.type === 'compaction/end') compaction = -1;
    if (event.type === 'assistant/message') {
      const { message } = event.data;
      messageId = message.id;
      pin = merge(inherited, byAnchor.get(step) ?? previousMcp);
    } else if (event.type === 'tool/call') {
      callNames.set(event.data.callId, event.data.name);
      calls.set(event.seq, { id: event.data.callId, name: event.data.name });
      pin = merge(inherited, byAnchor.get(step) ?? previousMcp);
    } else if (event.type === 'tool/result') {
      const { message } = event.data;
      messageId = message.id;
      const seq = event.sourceEventSeqs?.[0];
      const own = seq === undefined ? undefined : calls.get(seq);
      const name =
        own?.id === message.toolCallId
          ? own.name
          : callNames.get(message.toolCallId);
      if (
        !message.isError &&
        name &&
        isAccountMcpTool(name) &&
        !name.endsWith('__load_tools')
      ) {
        const source = seq === undefined ? undefined : receipts.get(seq)?.pin;
        const direct =
          source && name.startsWith(`mcp__${source.appKey}__`)
            ? [source]
            : 'unconfirmed';
        pin = merge(inherited, direct);
        previousMcp = merge(previousMcp, direct);
        relevant = true;
      }
    } else if (event.type === 'user/message') {
      messageId = event.data.id;
      if (event.data.source.kind === 'compact-checkpoint')
        pin = byAnchor.get(compaction) ?? merge(inherited, previousMcp);
    } else if (event.type === 'compaction/summary') {
      pin = byAnchor.get(compaction) ?? merge(inherited, previousMcp);
    }
    if (pin === 'unconfirmed' || pin.length) {
      bySequence.set(event.seq, pin);
      if (messageId)
        messages.set(messageId, merge(messages.get(messageId) ?? noPins, pin));
      relevant = true;
    }
  }

  return {
    relevant,
    sourcesForAssistant(messageId: string) {
      return messages.get(messageId) ?? noPins;
    },
    project(
      request: GenerateOptions,
      allowed: (pin: AccountMcpPin) => boolean,
    ) {
      const current = (pins: PinSet) =>
        pins !== 'unconfirmed' && pins.every(allowed);
      const removed = new Set<string>();
      const dropCalls = new Set<string>();
      const announced = new Set<string>();
      for (const message of request.messages) {
        const id =
          'id' in message && typeof message.id === 'string'
            ? message.id
            : undefined;
        const pins = id ? (messages.get(id) ?? noPins) : noPins;
        if (!current(pins) && id) removed.add(id);
        if (message.role === 'tool' && !current(pins))
          dropCalls.add(message.toolCallId);
        if (message.role === 'assistant') {
          for (const block of message.content)
            if (block.type === 'tool-call') {
              announced.add(block.id);
              if (!current(pins)) dropCalls.add(block.id);
            }
        }
      }
      const sources = new Map<string, AccountMcpPin>();
      let changed = false;
      const projected = request.messages.flatMap<
        GenerateOptions['messages'][number]
      >((message) => {
        const id =
          'id' in message && typeof message.id === 'string'
            ? message.id
            : undefined;
        if (
          (id && removed.has(id)) ||
          (message.role === 'tool' &&
            (dropCalls.has(message.toolCallId) ||
              (callNames.has(message.toolCallId) &&
                !announced.has(message.toolCallId) &&
                isAccountMcpTool(callNames.get(message.toolCallId)!))))
        ) {
          changed = true;
          return [];
        }
        if (id) {
          const pins = messages.get(id);
          if (pins && pins !== 'unconfirmed')
            for (const pin of pins) sources.set(accountMcpPinKey(pin), pin);
        }
        if (message.role !== 'assistant') return [message];
        const content = message.content.filter(
          (block) => block.type !== 'tool-call' || !dropCalls.has(block.id),
        );
        if (content.length === message.content.length) return [message];
        changed = true;
        return content.length ? [{ ...message, content }] : [];
      });
      if (sources.size > accountMcpHistoryLimit)
        throw Error('应用历史授权范围暂时无法确认。请在当前员工的新会话重试。');
      return {
        pins: [...sources.values()],
        request: changed ? { ...request, messages: projected } : request,
      };
    },
  };
}
