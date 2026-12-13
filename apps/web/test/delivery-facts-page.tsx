// Real UI components over the isolated PostgreSQL fixture's authorized HTTP.
import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ChatMessageSchema,
  nativeExecutionFailureText,
  TaskNextStepsSchema,
  type TaskNextSteps,
} from '@allrice/contracts';
import {
  ArtifactSummaryCards,
  ArtifactWorkbench,
} from '../app/chatflow/artifact-workbench';
import { useArtifactWorkbench } from '../app/chatflow/use-artifact-workbench';
import { AssistantMarkdown } from '../app/chatflow/assistant-markdown';
import { presentReplyFailure } from '../lib/chatflow/reply-failure-copy';
import { TaskSuggestions } from '../app/chatflow/task-suggestions';
import type { Message } from '../app/chatflow/chatflow-types';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
const input = JSON.parse(
  document.getElementById('fixture-input')!.textContent!,
) as {
  sessionId: string;
  workspaceId: string;
  tenantHeaders: Record<string, string>;
};
function Fixture() {
  const [open, setOpen] = useState(false),
    [facts, setFacts] = useState<{
      messages: Message[];
      next: TaskNextSteps;
    } | null>(null);
  const onOpen = useCallback(() => setOpen(true), []),
    onClose = useCallback(() => setOpen(false), []);
  const w = useArtifactWorkbench({ ...input, enabled: true, onOpen, onClose });
  useEffect(() => {
    const abort = new AbortController();
    void fetch('/fixture/facts', { signal: abort.signal })
      .then((r) => r.json())
      .then((body) => {
        if (!abort.signal.aborted)
          setFacts({
            messages: ChatMessageSchema.array()
              .parse(body.messages)
              .map((m) => ({ ...m, attachments: [] })),
            next: TaskNextStepsSchema.parse(body.next),
          });
      });
    return () => abort.abort();
  }, []);
  return (
    <main
      style={{
        height: '100dvh',
        display: 'grid',
        gridTemplateColumns: open ? 'minmax(0,1fr) 620px' : '1fr',
      }}
    >
      <section style={{ padding: 20 }}>
        {facts?.messages
          .filter(
            (message) =>
              message.role === 'assistant' && message.status === 'failed',
          )
          .map((message) => (
            <AssistantMarkdown
              key={message.id}
              text={
                presentReplyFailure({
                  code: message.errorCode,
                  text: message.content.text,
                  nativeText: nativeExecutionFailureText(message.errorCode),
                  budgetWarning: !!message.content.budgetWarning,
                  modelFailureCategory: message.content.modelFailureCategory,
                  reference: message.runId,
                }).body
              }
            />
          ))}
        <ArtifactSummaryCards artifacts={w.artifacts} onOpen={w.show} />
        {facts && (
          <TaskSuggestions
            suggestions={[]}
            draft=""
            busy={false}
            compact
            attachmentCount={0}
            readiness={null}
            onPrepare={() => {}}
            onPreparation={() => {}}
            nextSteps={facts.next}
          />
        )}
      </section>
      {open && (
        <ArtifactWorkbench
          open
          width={620}
          {...input}
          dockScope={`fixture/${input.sessionId}`}
          artifacts={w.artifacts}
          selectedId={w.selectedId}
          nextCursor={w.nextCursor}
          listError={w.error}
          listLoading={w.loading}
          narrow={false}
          onSelect={w.show}
          onClose={w.close}
          onReload={w.reload}
          readOnly
        />
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
