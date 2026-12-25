import type { Context } from '@deepseek-ai/cordis';
import { UserTextRun } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { useLayoutEffect, useRef, useState } from 'react';
import { displayCitationText } from '../../../apps/web/lib/chatflow/document-reader-model';

// The native Markdown component has no text-projection option. Its parsed
// text leaves are the presentation boundary, after its code and math nodes
// have been separated and without changing a Session event or a reply receipt.
export function observeNativeSearchCitations(root: HTMLElement) {
  const searchText = [
    '[data-chat-flow-kind="assistant-step"]',
    '[data-web="search"]',
    // rc.4 marks ToolDetails Markdown with a generated _prose class.
    '[data-step-process-content] [data-tool] [class$="_prose"]',
  ].join(', ');
  const literal = 'code, pre, math, .katex, .md-math, [contenteditable]';
  const projected = new WeakMap<Text, { raw: string; display: string }>();
  const clean = (text: Text) => {
    const parent = text.parentElement;
    if (!parent?.closest(searchText) || parent.closest(literal)) return;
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
    const rows = node.closest(searchText)
      ? [node]
      : node.querySelectorAll(searchText);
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

type UserText = PropsRuntime<'conversation.user.text.node', 'text'>;

function ChildTaskText({ ctx, props }: { ctx: Context; props: UserText }) {
  const { sessionId, node, useProjection, useSession, useChat } = props;
  const element = useRef<HTMLSpanElement>(null);
  const [rowKey, setRowKey] = useState<string>();
  useLayoutEffect(() => {
    setRowKey(
      element.current
        ?.closest('[data-chat-node-key]')
        ?.getAttribute('data-chat-node-key') ?? undefined,
    );
  }, []);
  const row = useChat((chat) => (rowKey ? chat.nodes.get(rowKey) : undefined));
  const identity = useProjection('subagent');
  const address = useSession((session) => session.subagent?.address);

  let text = node.data.display ?? node.data.text;
  const binding = ctx.sessions.binding(sessionId);
  if (
    binding &&
    address?.mode === 'continuable' &&
    address.childSessionId === sessionId &&
    identity?.mode === 'continuable' &&
    (row?.kind === 'user' || row?.kind === 'steering') &&
    identity.seq < row.anchorSeq
  ) {
    const { entries, hasMore } = binding.eventSource.getSnapshot();
    const prompt = entries.find(
      ({ event }) => event.seq > identity.seq && event.type === 'user/message',
    )?.event;
    // Only the first prompt after this child's authoritative descriptor gets
    // the historical guidance. Its separate block must match byte for byte.
    if (
      (!hasMore || (entries[0]?.event.seq ?? Infinity) <= identity.seq) &&
      prompt?.type === 'user/message' &&
      prompt.seq === row.anchorSeq &&
      prompt.data.source.kind === 'user'
    ) {
      const content = prompt.data.content;
      const first = content[0];
      const last = content[1];
      if (
        content.length === 2 &&
        first?.type === 'text' &&
        last?.type === 'text' &&
        last.text === returnGuidance(address.parentSessionId) &&
        text === node.data.text &&
        node.data.text === (first.text + last.text).slice(node.start, node.end)
      ) {
        text = first.text.slice(node.start, node.end);
      }
    }
  }
  return (
    <span ref={element}>
      <UserTextRun text={text} />
    </span>
  );
}

export function bindNativeChildTaskText(ctx: Context) {
  const name = 'conversation.user.text.node';
  // RC.4's user row owns the native message source and action slots. Filter
  // the plain-text display at its public leaf while keeping those seats live.
  ctx.slots.inject(name, () =>
    ctx.slots.register(
      { name, key: 'text', priority: 90 },
      (props: UserText) =>
        props.raw.includes('Your parent agent id is ') ? (
          <ChildTaskText ctx={ctx} props={props} />
        ) : (
          <UserTextRun text={props.node.data.display ?? props.node.data.text} />
        ),
    ),
  );
}
