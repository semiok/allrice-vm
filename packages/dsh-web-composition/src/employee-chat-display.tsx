import type { Context } from '@deepseek-ai/cordis';
import type {
  PropsRuntime,
  SlotComponent,
} from '@deepseek-ai/dsh-client-ui-slots';
import { displayCitationText } from '../../../apps/web/lib/chatflow/document-reader-model';

// The native Markdown component has no text-projection option. Its parsed
// text leaves are the presentation boundary, after its code and math nodes
// have been separated and without changing a Session event or a reply receipt.
export function observeNativeSearchCitations(root: HTMLElement) {
  const assistant = '[data-chat-flow-kind="assistant-step"]';
  const literal = 'code, pre, math, .katex, .md-math, [contenteditable]';
  const projected = new WeakMap<Text, { raw: string; display: string }>();
  const clean = (text: Text) => {
    const parent = text.parentElement;
    if (!parent?.closest(assistant) || parent.closest(literal)) return;
    let first = text;
    while (first.previousSibling instanceof Text) first = first.previousSibling;
    const run: { node: Text; raw: string }[] = [];
    for (
      let node: Node | null = first;
      node instanceof Text;
      node = node.nextSibling
    ) {
      const previous = projected.get(node);
      run.push({
        node,
        raw: previous?.display === node.data ? previous.raw : node.data,
      });
    }
    const raw = run.map(({ raw }) => raw).join('');
    if (!raw.includes('\uE200')) return;
    const display = displayCitationText(raw, true);
    let start = 0;
    for (const part of run) {
      const end = start + part.raw.length;
      const next = display.slice(start, end);
      projected.set(part.node, { raw: part.raw, display: next });
      if (part.node.data !== next) part.node.data = next;
      start = end;
    }
  };
  const visit = (node: Node) => {
    if (node instanceof Text) return clean(node);
    if (!(node instanceof HTMLElement)) return;
    const rows = node.closest(assistant)
      ? [node]
      : node.querySelectorAll(assistant);
    for (const row of rows) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) clean(walker.currentNode as Text);
    }
  };
  visit(root);
  const observer = new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === 'characterData') visit(change.target);
      else for (const node of change.addedNodes) visit(node);
    }
  });
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  return () => observer.disconnect();
}

function returnGuidance(parentId: string) {
  const parent = JSON.stringify(parentId);
  return `Your parent agent id is ${parent}. Before you finish, send your result to that agent with send_message({ agent_id: ${parent}, message: "<self-contained result>" }). The parent shares your workspace but does not automatically receive your transcript, tool output, or reasoning. Send earlier messages as well when a finding changes what the parent should do next; sending a message does not end your turn.`;
}

type UserRow = PropsRuntime<'conversation.chat.node', 'user' | 'steering'>;

/** DSH appends the guidance as a separate block of the first admitted prompt
 * after this child's own descriptor. A later prompt, a seed from a parent, or
 * a matching substring in the task body is never the injection. */
function useDisplayedChildTask(ctx: Context, props: UserRow): UserRow {
  const { sessionId, node, useProjection, useSession } = props;
  const identity = useProjection('subagent');
  const address = useSession((session) => session.subagent?.address);
  // The in-process spawn/fork tools publish one task text block. Guidance,
  // when installed by DSH, is a separate second block.
  if (node.data.content.length !== 2 || node.data.content[0]?.type !== 'text')
    return props;
  const last = node.data.content.at(-1);
  if (
    last?.type !== 'text' ||
    !last.text.startsWith('Your parent agent id is ')
  )
    return props;
  const binding = ctx.sessions.binding(sessionId);
  if (
    !binding ||
    address?.mode !== 'continuable' ||
    address.childSessionId !== sessionId ||
    last.text !== returnGuidance(address.parentSessionId)
  )
    return props;
  if (identity?.mode !== 'continuable' || identity.seq >= node.data.seq)
    return props;
  const { entries, hasMore } = binding.eventSource.getSnapshot();
  if (hasMore && (entries[0]?.event.seq ?? Infinity) > identity.seq)
    return props;
  const prompt = entries.find(
    ({ event }) => event.seq > identity.seq && event.type === 'user/message',
  )?.event;
  if (
    prompt?.type !== 'user/message' ||
    prompt.seq !== node.data.seq ||
    prompt.data.source.kind !== 'user'
  )
    return props;
  return Object.assign({}, props, {
    node: {
      ...node,
      data: { ...node.data, content: node.data.content.slice(0, -1) },
    },
  });
}

export function bindNativeChildTaskText(ctx: Context) {
  const name = 'conversation.chat.node';
  for (const key of ['user', 'steering'] as const) {
    ctx.slots.inject(name, () => {
      let source: ReturnType<typeof ctx.slots.entries>[number] | undefined;
      let remove: (() => void) | undefined;
      const reconcile = () => {
        const next = ctx.slots
          .entries(name)
          .find(
            ({ options, locale, children }) =>
              options.key === key &&
              locale === 'chat' &&
              options.priority === undefined &&
              !children,
          );
        if (next === source) return;
        source = next;
        remove?.();
        remove = undefined;
        if (!next) return;
        const User = next.component as SlotComponent<UserRow>;
        remove = ctx.slots.register(
          { name, key, locale: 'chat', priority: -100 },
          function ChildTaskMessage(props: UserRow) {
            const display = useDisplayedChildTask(ctx, props);
            return <User {...display} />;
          },
        );
      };
      const off = ctx.slots.subscribe(name, reconcile);
      reconcile();
      return () => {
        off();
        remove?.();
      };
    });
  }
}
