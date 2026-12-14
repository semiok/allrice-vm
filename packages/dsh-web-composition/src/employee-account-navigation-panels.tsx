import { StatusNotice } from '@allrice/ui/workbench';
import { Button, InlineEditor } from '@deepseek-ai/dsh-client-ui-primitives';
import { useLayoutEffect, useRef, useState } from 'react';
import css from './employee-new-session-guide.module.css';

export function NewSessionGreeting({
  name,
  children,
}: {
  name?: string;
  children: string;
}) {
  return (
    <header className={css.welcome}>
      <h1>{name ? `你好，我是${name}` : '你好'}</h1>
      <p>{children}</p>
    </header>
  );
}

export function PendingNewSession({
  name,
  draft,
  onDraft,
  onEditable,
}: {
  name?: string;
  draft: string;
  onDraft(value: string): void;
  onEditable?(): void;
}) {
  const [text, setText] = useState(draft);
  const focused = useRef(false);
  useLayoutEffect(() => {
    if (focused.current) return;
    focused.current = true;
    onEditable?.();
  }, [onEditable]);
  return (
    <section className={css.shell} aria-label="新会话">
      <div className={`${css.column} ${css.home}`}>
        <NewSessionGreeting name={name}>可以先输入问题。</NewSessionGreeting>
        <div className={css.preparingDraftFrame}>
          <InlineEditor
            label="输入问题"
            value={text}
            onChange={(value) => {
              setText(value);
              onDraft(value);
            }}
            onSave={() => {}}
            onCancel={() => {}}
          />
        </div>
      </div>
    </section>
  );
}

export function UnavailableSavedSession({
  archive,
}: {
  archive?: () => Promise<void>;
}) {
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'failed'>(
    'idle',
  );
  return (
    <div className={css.unavailableSession}>
      <StatusNotice>
        {state === 'done'
          ? '会话已归档。'
          : '该会话的原始数据位于旧云盘，当前无法打开。'}
      </StatusNotice>
      {archive && state !== 'done' && (
        <Button
          variant="outline"
          disabled={state === 'working'}
          onClick={() => {
            setState('working');
            void archive().then(
              () => setState('done'),
              () => setState('failed'),
            );
          }}
        >
          {state === 'working' ? '正在归档…' : '归档此会话'}
        </Button>
      )}
      {state === 'failed' && (
        <StatusNotice>暂时无法归档，请重试。</StatusNotice>
      )}
    </div>
  );
}
