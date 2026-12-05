import type {} from '@deepseek-ai/dsh-compaction/types';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';

export type AccountToolDisclosure = Readonly<{
  boundaries: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  projectedReplies: ReadonlySet<string>;
}>;

export type DisclosureKind = 'human-tools' | 'brand-media' | 'goal';
export const accountHistoryRecord = 'plugin:allrice/account-history-proof';
export const accountDisclosurePolicy = 1;
export const projectedBrandCompactions = new WeakSet<GenerateOptions>();

export function isNativeCompactionRecord(
  event: Extract<SessionEvent, { type: 'user/message' }>,
) {
  const source = event.data.source;
  return (
    source.kind === 'compact-checkpoint' &&
    typeof source.compactionId === 'string' &&
    source.compactionId.length > 0 &&
    typeof event.surfaceOp === 'object' &&
    event.surfaceOp.op === 'replace' &&
    event.sourceEventSeqs !== undefined &&
    event.sourceEventSeqs.length > 2 &&
    event.sourceEventSeqs.every((seq) => Number.isSafeInteger(seq))
  );
}

/** The visible request can start at a compacted checkpoint. Attribute the
 * remaining reply and notice IDs against the original native journal. */
export function readAccountToolDisclosure(
  events: readonly SessionEvent[],
  restricts: (name: string, args: string) => boolean,
  kind: DisclosureKind = 'brand-media',
): AccountToolDisclosure {
  const boundaries = new Set<string>();
  const hidden = new Set<string>();
  const projectedReplies = new Set<string>();
  const restrictedSequences = new Set<number>();
  const calls = new Map<string, boolean>();
  const toolResults = new Map<number, boolean>();
  const repeated = new Map<string, boolean>();
  const safeSummaries = new Map<
    number,
    { anchor: number; compactionId: string }
  >();
  let compacting:
    { anchor: number; compactionId: string; projected: boolean } | undefined;
  let step:
    | { anchor: number; turn: number; index: number; projected: boolean }
    | undefined;
  let afterRestrictedCall: boolean = false;
  let firstInput = true;
  let humanInput = false;
  let automation: 'schedule' | 'goal' | undefined;
  let memoryOffered = false;
  const hide = (id: string, sequence: number) => {
    hidden.add(id);
    restrictedSequences.add(sequence);
  };

  for (const event of events) {
    const pluginEvent = event as {
      type: string;
      ignorable?: true;
      data: unknown;
    };
    if (
      pluginEvent.type === accountHistoryRecord &&
      pluginEvent.ignorable &&
      pluginEvent.data &&
      typeof pluginEvent.data === 'object'
    ) {
      const { phase, anchor, protectedKinds, disclosurePolicy } =
        pluginEvent.data as Record<string, unknown>;
      if (
        disclosurePolicy === accountDisclosurePolicy &&
        Array.isArray(protectedKinds) &&
        protectedKinds.includes(kind)
      ) {
        if (
          phase === 'compaction' &&
          compacting &&
          anchor === compacting.anchor
        )
          compacting.projected = true;
        if (phase === 'assistant' && step && anchor === step.anchor)
          step.projected = true;
      }
    }
    switch (event.type) {
      case 'turn/start':
        firstInput = true;
        afterRestrictedCall = false;
        humanInput = false;
        automation = undefined;
        step = undefined;
        calls.clear();
        break;
      case 'step/start':
        step = {
          anchor: event.seq,
          turn: event.data.turn,
          index: event.data.step,
          projected: false,
        };
        break;
      case 'step/end':
      case 'turn/end':
        step = undefined;
        break;
      case 'request/header':
        memoryOffered = Boolean(
          event.data.header.tools?.some(
            ({ name }) =>
              name === 'mcp__allrice__memory_read' ||
              name === 'mcp__allrice__memory_remember',
          ),
        );
        break;
      case 'compaction/start':
        compacting = {
          anchor: event.seq,
          compactionId: event.data.compactionId,
          projected: false,
        };
        break;
      case 'compaction/summary':
        if (
          compacting?.projected &&
          event.data.compactionId === compacting.compactionId &&
          event.data.llmStreamCall === true
        )
          safeSummaries.set(event.seq, compacting);
        break;
      case 'compaction/end':
        compacting = undefined;
        break;
      case 'user/message': {
        const { id, source } = event.data;
        const inputKind: string = source.kind;
        if (source.kind === 'user') {
          humanInput = true;
          if (
            kind === 'goal' ||
            (firstInput && kind === 'human-tools' && restrictedSequences.size)
          )
            afterRestrictedCall = true;
          firstInput = false;
        } else if (inputKind === 'schedule' || inputKind === 'goal') {
          automation = inputKind;
          if (firstInput) boundaries.add(id);
          firstInput = false;
        } else if (
          ['agent-message', 'subagent-settled'].includes(source.kind)
        ) {
          firstInput = false;
        } else if (source.kind === 'compact-checkpoint') {
          // rc.2 cites the compaction, the summary and the replaced nodes.
          // Older checkpoints without the replaced nodes cannot prove scope.
          const sources = event.sourceEventSeqs;
          const summary =
            sources?.[1] === undefined
              ? undefined
              : safeSummaries.get(sources[1]);
          if (
            isNativeCompactionRecord(event) && sources
              ? !(
                  summary &&
                  summary.anchor === sources[0] &&
                  summary.compactionId === source.compactionId
                ) && sources.some((seq) => restrictedSequences.has(seq))
              : restrictedSequences.size > 0
          )
            hide(id, event.seq);
        } else if (
          source.kind === 'repeat-tool-reminder' &&
          source.form === 'notice' &&
          typeof source.summary === 'string'
        ) {
          const separator = source.summary.lastIndexOf(' × ');
          if (
            afterRestrictedCall ||
            (separator >= 0 && repeated.get(source.summary.slice(0, separator)))
          )
            hide(id, event.seq);
        }
        break;
      }
      case 'assistant/message': {
        const { id, content } = event.data.message;
        const proof =
          step?.projected &&
          step.turn === event.data.turn &&
          step.index === event.data.step
            ? step
            : undefined;
        if (proof) {
          projectedReplies.add(id);
          proof.projected = false;
        }
        // Older automation had access to earlier input. A real projected
        // dispatch establishes that this reply did not receive that history.
        const derived: boolean =
          !proof &&
          (afterRestrictedCall ||
            (kind === 'human-tools' &&
              humanInput &&
              (memoryOffered || automation === 'schedule')) ||
            (kind !== 'brand-media' &&
              automation !== undefined &&
              restrictedSequences.size > 0));
        if (derived) hide(id, event.seq);
        calls.clear();
        let restricted = false;
        for (const block of content) {
          if (block.type !== 'tool-call') continue;
          const privateCall: boolean =
            derived || restricts(block.name, block.arguments);
          restricted ||= privateCall;
          calls.set(block.id, Boolean(calls.get(block.id) || privateCall));
          repeated.set(block.name, privateCall);
        }
        afterRestrictedCall = derived || (restricted && !proof);
        if (derived || restricted) restrictedSequences.add(event.seq);
        break;
      }
      case 'tool/result': {
        const { id, toolCallId } = event.data.message;
        const source = event.sourceEventSeqs?.[0];
        const previous =
          source !== undefined &&
          typeof event.surfaceOp === 'object' &&
          event.surfaceOp.op === 'replace' &&
          event.surfaceOp.startSeq === source &&
          event.surfaceOp.endSeq === source
            ? toolResults.get(source)
            : undefined;
        const restricted =
          previous ?? calls.get(toolCallId) ?? afterRestrictedCall;
        toolResults.set(event.seq, restricted);
        if (restricted) hide(id, event.seq);
        break;
      }
    }
  }
  return { boundaries, hidden, projectedReplies };
}
