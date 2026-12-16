import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  IconChevronLeftOutlineRegular,
  IconPlusOutlineRegular,
  IconSendOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { Button, IconButton, StatusNotice } from '@allrice/ui/workbench';
import type { DraftGuideInput } from './employee-new-session-guide';
import { DraftTeamTaskToggle, watchDraftTeamTask } from './employee-ant-collab';
import type { VocationalSkillScope } from './employee-vocational-skills-http';
import css from './employee-new-session-guide.module.css';

export type DraftModel = {
  key: string;
  label: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
};

export function waitForDraftSnapshot<T>(
  read: () => T | undefined,
  subscribe: (listener: () => void) => () => void,
  signal: AbortSignal,
) {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const off = subscribe(update);
    function dispose() {
      off();
      signal.removeEventListener('abort', abort);
    }
    function abort() {
      dispose();
      reject(signal.reason);
    }
    function update() {
      if (signal.aborted) return abort();
      const value = read();
      if (value === undefined) return;
      dispose();
      resolve(value);
    }
    signal.addEventListener('abort', abort, { once: true });
    update();
  });
}

type DraftInput = {
  text: string;
  files: readonly File[];
  models: readonly DraftModel[];
  model?: DraftModel;
  teamEnabled?: boolean;
  teamAllowed: boolean;
  busy: boolean;
  failure?: 'create' | 'check' | 'prepare';
};

export class EmployeeSessionDraft {
  private readonly listeners = new Set<() => void>();
  private value: DraftInput = {
    text: '',
    files: [],
    models: [],
    teamAllowed: false,
    busy: false,
  };

  constructor(
    readonly key: number,
    readonly scope: VocationalSkillScope,
    readonly name: string,
    readonly signal: AbortSignal,
    readonly column?: CSSProperties,
  ) {
    signal.addEventListener(
      'abort',
      () => {
        this.value = {
          ...this.value,
          text: '',
          files: [],
          models: [],
          model: undefined,
          teamAllowed: false,
          teamEnabled: undefined,
        };
        this.listeners.forEach((listener) => listener());
        this.listeners.clear();
      },
      { once: true },
    );
  }

  readonly snapshot = () => this.value;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  patch(part: Partial<DraftInput>) {
    if (this.signal.aborted) return;
    this.value = { ...this.value, ...part };
    this.listeners.forEach((listener) => listener());
  }
}

export function EmployeeSessionDraftView({
  draft,
  teamAvailable,
  renderGuide,
  send,
  showSidebar,
}: {
  draft: EmployeeSessionDraft;
  teamAvailable: boolean;
  renderGuide(input: DraftGuideInput): ReactNode;
  send(): void;
  showSidebar(): void;
}) {
  const input = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const editor = useRef<HTMLTextAreaElement>(null);
  const attachments = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!draft.signal.aborted) editor.current?.focus({ preventScroll: true });
  }, [draft]);

  useEffect(() => {
    if (!teamAvailable) return;
    return watchDraftTeamTask(draft.scope, draft.signal, (teamAllowed) =>
      draft.patch({ teamAllowed }),
    );
  }, [draft, teamAvailable]);

  const editable = () => !draft.signal.aborted && !draft.snapshot().busy;
  const canSend =
    !input.busy && (!!input.text.trim() || input.files.length > 0);
  return (
    <section
      aria-label="新建对话"
      className={`${css.shell} ${css.draftShell}`}
      data-allrice-session-draft=""
      style={draft.column}
    >
      {renderGuide({
        target: draft.scope,
        signal: draft.signal,
        name: draft.name,
        teamAllowed: input.teamAllowed,
        current: editable,
        insert(text) {
          if (!editable()) return;
          const previous = draft.snapshot().text;
          draft.patch({ text: previous ? previous + '\n' + text : text });
          editor.current?.focus({ preventScroll: true });
        },
      })}
      <div className={`${css.column} ${css.draftDock}`}>
        {input.failure && (
          <StatusNotice tone={input.failure === 'check' ? 'neutral' : 'danger'}>
            {input.failure === 'check'
              ? '暂时无法确认会话是否已创建。'
              : input.failure === 'create'
                ? '暂时无法创建会话。可以重试。'
                : '暂时无法发送首条消息。可以重试。'}
          </StatusNotice>
        )}
        <form
          className={css.draftCard}
          aria-busy={input.busy}
          onSubmit={(event) => {
            event.preventDefault();
            if (canSend) send();
          }}
        >
          <textarea
            ref={editor}
            data-composer-input=""
            aria-label="写下第一条消息"
            placeholder={`发消息给${draft.name}…`}
            name="draft"
            autoComplete="off"
            rows={1}
            value={input.text}
            readOnly={input.busy}
            onChange={(event) => draft.patch({ text: event.target.value })}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                if (canSend) send();
              }
            }}
          />
          {input.files.length > 0 && (
            <ul className={css.draftFiles}>
              {input.files.map((file, index) => (
                <li key={index}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={input.busy}
                    aria-label={`移除附件 ${file.name}`}
                    onClick={() =>
                      draft.patch({
                        files: input.files.filter((_, i) => i !== index),
                      })
                    }
                  >
                    {file.name} ×
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className={css.draftControls}>
            <input
              ref={attachments}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (editable())
                  draft.patch({
                    files: [
                      ...draft.snapshot().files,
                      ...(event.target.files ?? []),
                    ],
                  });
                event.target.value = '';
              }}
            />
            <IconButton
              type="button"
              variant="ghost"
              aria-label="添加附件"
              disabled={input.busy}
              onClick={() => attachments.current?.click()}
            >
              <IconPlusOutlineRegular size={16} />
            </IconButton>
            {input.teamAllowed && (
              <DraftTeamTaskToggle
                enabled={input.teamEnabled !== false}
                disabled={input.busy}
                change={(teamEnabled) => draft.patch({ teamEnabled })}
              />
            )}
            <div className={css.draftTrailing}>
              <select
                aria-label="选择模型"
                value={input.model?.key ?? ''}
                disabled={input.busy || !input.models.length}
                onChange={(event) =>
                  draft.patch({
                    model: input.models.find(
                      ({ key }) => key === event.target.value,
                    ),
                  })
                }
              >
                <option value="">默认模型</option>
                {input.models.map((model) => (
                  <option key={model.key} value={model.key}>
                    {model.label}
                  </option>
                ))}
              </select>
              {input.failure ? (
                <Button type="submit" size="sm" disabled={!canSend}>
                  {input.failure === 'check' ? '核对状态' : '重试'}
                </Button>
              ) : (
                <IconButton
                  type="submit"
                  aria-label="发送消息"
                  className={css.draftSend}
                  shape="circle"
                  disabled={!canSend}
                >
                  <IconSendOutlineRegular size={18} />
                </IconButton>
              )}
            </div>
          </div>
        </form>
      </div>
      <IconButton
        type="button"
        variant="ghost"
        aria-label="展开侧边栏"
        className={css.draftSidebar}
        onClick={showSidebar}
      >
        <IconChevronLeftOutlineRegular size={16} />
      </IconButton>
    </section>
  );
}
