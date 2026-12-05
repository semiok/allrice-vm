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
  const calls = new Map<string, boolean>();
  const repeated = new Map<string, boolean>();
  let afterRestrictedCall = false;
  let hasRestrictedHistory = false;
  let firstInput = true;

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
          // A native checkpoint can summarize earlier replies even when the
          // visible branch lost their original tool-call edges.
          if (hasRestrictedHistory) hidden.add(id);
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
            hidden.add(id);
        }
        break;
      }
      case 'assistant/message': {
        const { id, content } = event.data.message;
        if (afterRestrictedCall) hidden.add(id);
        calls.clear();
        let restricted = afterRestrictedCall;
        for (const block of content) {
          if (block.type !== 'tool-call') continue;
          const privateCall =
            afterRestrictedCall || restricts(block.name, block.arguments);
          restricted ||= privateCall;
          calls.set(block.id, Boolean(calls.get(block.id) || privateCall));
          repeated.set(block.name, privateCall);
        }
        afterRestrictedCall = restricted;
        hasRestrictedHistory ||= restricted;
        break;
      }
      case 'tool/result': {
        const { id, toolCallId } = event.data.message;
        if (calls.get(toolCallId) ?? afterRestrictedCall) hidden.add(id);
        break;
      }
    }
  }
  return { boundaries, hidden };
}
