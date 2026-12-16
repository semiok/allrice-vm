import {
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  IconPaperclipOutlineRegular,
  IconSendOutlineRegular,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  Button,
  IconButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusNotice,
} from '@allrice/ui/workbench';
import { DshTextarea } from '../../../apps/web/components/dsh-textarea';
import type { DraftGuideInput } from './employee-new-session-guide';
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
  model?: DraftModel | 'default';
  teamEnabled?: boolean;
  teamAllowed: boolean;
  busy: boolean;
  focusRequest: number;
  failure?: 'create' | 'check' | 'retry-create' | 'prepare';
};

export class EmployeeSessionDraft {
  private readonly listeners = new Set<() => void>();
  private value: DraftInput = {
    text: '',
    files: [],
    models: [],
    teamAllowed: false,
    busy: false,
    focusRequest: 0,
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

  focus() {
    this.patch({ focusRequest: this.value.focusRequest + 1 });
  }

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
  renderGuide,
  send,
}: {
  draft: EmployeeSessionDraft;
  renderGuide(input: DraftGuideInput): ReactNode;
  send(): void;
}) {
  const input = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const field = useRef<HTMLDivElement>(null);
  const attachments = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!draft.signal.aborted)
      field.current?.querySelector('textarea')?.focus({ preventScroll: true });
  }, [draft, input.focusRequest]);

  const editable = () => !draft.signal.aborted && !draft.snapshot().busy;
  const selectedModel =
    typeof input.model === 'object' ? input.model : undefined;
  const modelValue =
    input.model === 'default' ? 'default' : (selectedModel?.key ?? 'current');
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
          field.current
            ?.querySelector('textarea')
            ?.focus({ preventScroll: true });
        },
      })}
      <div className={`${css.column} ${css.draftDock}`}>
        {input.failure && (
          <StatusNotice tone={input.failure === 'check' ? 'neutral' : 'danger'}>
            {input.failure === 'check'
              ? '暂时无法确认会话是否已创建。'
              : input.failure === 'retry-create'
                ? '仍未确认会话创建结果。可以重试原请求。'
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
          <div className={css.draftEditor} ref={field}>
            <DshTextarea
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
          </div>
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
              <IconPaperclipOutlineRegular size={16} />
            </IconButton>
            {input.teamAllowed && (
              <label className={css.draftTeam}>
                <span>团队任务</span>
                <Switch
                  label="当前会话的团队任务"
                  checked={input.teamEnabled !== false}
                  disabled={input.busy}
                  onChange={() =>
                    draft.patch({ teamEnabled: input.teamEnabled === false })
                  }
                />
              </label>
            )}
            <div className={css.draftTrailing}>
              <Select
                value={modelValue}
                disabled={input.busy || !input.models.length}
                onValueChange={(key) => {
                  if (key === 'current') {
                    draft.patch({ model: undefined });
                    return;
                  }
                  const model =
                    key === 'default'
                      ? 'default'
                      : input.models.find((option) => option.key === key);
                  if (model) draft.patch({ model });
                }}
              >
                <SelectTrigger aria-label="选择模型" className={css.draftModel}>
                  <SelectValue>
                    {selectedModel?.label ??
                      (input.model === 'default' || !input.models.length
                        ? '默认模型'
                        : '沿用当前模型')}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="current">沿用当前模型</SelectItem>
                  <SelectItem value="default">默认模型</SelectItem>
                  {input.models.map((model) => (
                    <SelectItem key={model.key} value={model.key}>
                      {model.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {input.failure ? (
                <Button type="submit" size="sm" disabled={!canSend}>
                  {input.failure === 'check'
                    ? '核对状态'
                    : input.failure === 'retry-create'
                      ? '重试原请求'
                      : '重试'}
                </Button>
              ) : (
                <IconButton
                  type="submit"
                  aria-label="发送消息"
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
    </section>
  );
}
