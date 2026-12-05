import type {} from '@deepseek-ai/dsh-compaction/types';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';

export type AccountToolDisclosure = Readonly<{
  boundaries: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
}>;

/** The visible request can start at a compacted checkpoint. Attribute the
 * remaining reply and notice IDs against the original native journal. */
export function readAccountToolDisclosure(
  events: readonly SessionEvent[],
  restricts: (name: string, args: string) => boolean,
): AccountToolDisclosure {
  const boundaries = new Set<string>();
  const hidden = new Set<string>();
  const restrictedSequences = new Set<number>();
  const calls = new Map<string, boolean>();
  const repeated = new Map<string, boolean>();
  let afterRestrictedCall: boolean = false;
  let firstInput = true;
  const hide = (id: string, sequence: number) => {
    hidden.add(id);
    restrictedSequences.add(sequence);
  };

  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        firstInput = true;
        afterRestrictedCall = false;
        calls.clear();
        break;
      case 'user/message': {
        const { id, source } = event.data;
        if (source.kind === 'user') {
          firstInput = false;
        } else if (['schedule', 'goal'].includes(source.kind)) {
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
          const cited =
            typeof event.surfaceOp === 'object' &&
            event.surfaceOp.op === 'replace' &&
            sources &&
            sources.length > 2;
          if (
            cited
              ? sources.some((seq) => restrictedSequences.has(seq))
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
        const derived: boolean = afterRestrictedCall;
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
        afterRestrictedCall = derived || restricted;
        if (afterRestrictedCall) restrictedSequences.add(event.seq);
        break;
      }
      case 'tool/result': {
        const { id, toolCallId } = event.data.message;
        if (calls.get(toolCallId) ?? afterRestrictedCall) hide(id, event.seq);
        break;
      }
    }
  }
  return { boundaries, hidden };
}
