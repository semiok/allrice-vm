import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from 'react';
import {
  Button as DshButton,
  IconPaperclipOutlineRegular,
  IconPlusOutlineMedium,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { DshTextarea } from '../../../apps/web/components/dsh-textarea';
import { accountPromptRetirementNotice } from '../../../apps/web/lib/d-entry/account-first-prompt';
import type { DraftGuideInput } from './employee-new-session-guide';
import { conversationWidthPreference } from './employee-account-navigation-panels';
import type { VocationalSkillScope } from './employee-vocational-skills-http';
import css from './employee-new-session-guide.module.css';

import {
  authorizedDraftModel,
  type DraftModel,
  type DraftModelPickerProps,
} from './employee-draft-model-picker';

import {
  editDraftText,
  replaceDraftRange,
  type DraftDocument,
  type DraftEdit,
} from './employee-draft-references';
import {
  createDraftCandidateSource,
  useDraftTriggerMenu,
} from './employee-draft-trigger-menu';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
const composerPlaceholder = '发消息或创建任务, / 调用指令, @ 文件或员工';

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

export type DraftComposerGeometry = {
  height: number;
  modelWidth?: number;
  modelCompact: boolean;
};

type DraftInput = DraftDocument & {
  files: readonly File[];
  models: readonly DraftModel[];
  modelsVerified: boolean;
  currentModel?: DraftModel;
  model?: DraftModel;
  modelsLoading: boolean;
  busy: boolean;
  submittedGeometry?: DraftComposerGeometry;
  restoring?: boolean;
  checkingReceipt?: boolean;
  focusRequest: number;
  validationError?: string;
  failure?: 'create' | 'check' | 'retry-create' | 'prepare';
};

export type EmployeeDraftHandoff = Pick<
  DraftInput,
  'text' | 'references' | 'skills' | 'files' | 'model' | 'failure'
> & {
  operationId?: string;
  requestId?: string;
  receivedCreation?: true;
  checkingReceipt?: true;
};

export type EmployeeDraftHandoffScope = Pick<
  VocationalSkillScope,
  'workspaceId' | 'employeeInstanceId'
>;

export type EmployeeDraftHandoffSnapshot = {
  scope: EmployeeDraftHandoffScope;
  draft?: EmployeeDraftHandoff;
};

export class EmployeeSessionDraft {
  private readonly listeners = new Set<() => void>();
  private readonly undoStack: DraftDocument[] = [];
  private readonly redoStack: DraftDocument[] = [];

  selection?: {
    start: number;
    end: number;
    direction: 'forward' | 'backward' | 'none';
  };
  private value: DraftInput = {
    text: '',
    files: [],
    models: [],
    modelsVerified: false,
    modelsLoading: false,
    busy: false,
    focusRequest: 0,
  };

  constructor(
    readonly key: number,
    readonly scope: VocationalSkillScope,
    readonly name: string,
    readonly signal: AbortSignal,
  ) {
    signal.addEventListener(
      'abort',
      () => {
        this.value = {
          ...this.value,
          text: '',
          references: undefined,
          skills: undefined,
          files: [],
          models: [],
          modelsVerified: false,
          model: undefined,
          currentModel: undefined,
        };
        this.listeners.forEach((listener) => listener());
        this.listeners.clear();
        this.undoStack.length = 0;
        this.redoStack.length = 0;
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

  edit(document: DraftDocument) {
    if (document === this.value) return;
    this.undoStack.push(this.document());
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack.length = 0;
    this.patch({ ...document, validationError: undefined });
  }

  undo(redo = false) {
    const from = redo ? this.redoStack : this.undoStack;
    const next = from.pop();
    if (!next) return;
    (redo ? this.undoStack : this.redoStack).push(this.document());
    this.patch({ ...next, validationError: undefined });
  }

  private document(): DraftDocument {
    const { text, references, skills } = this.value;
    return { text, references, skills };
  }

  patch(part: Partial<DraftInput>) {
    if (this.signal.aborted) return;
    this.value = { ...this.value, ...part };
    this.listeners.forEach((listener) => listener());
  }
}

export function FirstPromptComposerGeometry({
  sessionId,
  geometry,
  release,
}: {
  sessionId: string;
  geometry: DraftComposerGeometry;
  release(): void;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const card = anchor.current?.closest<HTMLElement>('[data-composer-card]');
    if (
      !card ||
      card
        .closest(
          '[data-conversation-variant="main"][data-conversation-session]',
        )
        ?.getAttribute('data-conversation-session') !== sessionId
    )
      return;
    const property = '--ar-first-prompt-composer-height';
    card.style.setProperty(property, geometry.height + 'px');
    const modelWidth = '--ar-first-prompt-model-width';
    if (geometry.modelWidth)
      card.style.setProperty(modelWidth, geometry.modelWidth + 'px');
    card.setAttribute('data-allrice-first-prompt-model', '');
    card.toggleAttribute(
      'data-allrice-first-prompt-model-compact',
      geometry.modelCompact,
    );
    const releaseModel = () => {
      card.style.removeProperty(modelWidth);
      card.removeAttribute('data-allrice-first-prompt-model');
      card.removeAttribute('data-allrice-first-prompt-model-compact');
    };
    const onClick = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          "[data-slot='conversation.input.model'] button, button[aria-label^='选择模型，当前']",
        )
      )
        releaseModel();
    };
    window.addEventListener('resize', releaseModel, { once: true });
    card.addEventListener('click', onClick, true);
    card.setAttribute('data-allrice-first-prompt-height', '');
    // Lexical may handle beforeinput without emitting a browser input event.
    card.addEventListener('beforeinput', release, true);
    return () => {
      card.removeEventListener('beforeinput', release, true);
      card.removeEventListener('click', onClick, true);
      window.removeEventListener('resize', releaseModel);
      card.style.removeProperty(property);
      releaseModel();
      card.removeAttribute('data-allrice-first-prompt-height');
    };
  }, [sessionId, geometry, release]);
  return <span ref={anchor} hidden />;
}

export function EmployeeSessionDraftView({
  Frame,
  ModelPicker,
  Notice,
  PendingMessage,
  draft,
  renderGuide,
  workspace,
  send,
  checkReceipt,
  retireUnrecorded,
  overlay = false,
}: {
  Frame: ComponentType<ComponentProps<'form'>>;
  ModelPicker: ComponentType<DraftModelPickerProps>;
  Notice: ComponentType<{ tone: 'neutral' | 'danger'; children: ReactNode }>;
  PendingMessage: ComponentType<{ className?: string; children: ReactNode }>;
  draft: EmployeeSessionDraft;
  renderGuide(input: DraftGuideInput): ReactNode;
  workspace(): Workspace | undefined;
  send(geometry: DraftComposerGeometry | undefined): void;
  checkReceipt?(): void;
  retireUnrecorded?(): Promise<void> | undefined;
  overlay?: boolean;
}) {
  const input = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const [retirementNotice, setRetirementNotice] = useState(0);
  const field = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const attachments = useRef<HTMLInputElement>(null);
  const composingUntil = useRef(0);
  const beforeEdit = useRef<DraftEdit | undefined>(undefined);
  useLayoutEffect(() => {
    const editor = field.current?.querySelector('textarea');
    if (!editor) return;
    function remember(event: InputEvent) {
      if (!editor) return;
      if (
        event.inputType === 'historyUndo' ||
        event.inputType === 'historyRedo'
      ) {
        if (event.cancelable) {
          event.preventDefault();
          draft.undo(event.inputType === 'historyRedo');
        }
        return;
      }
      beforeEdit.current = {
        start: editor.selectionStart,
        end: editor.selectionEnd,
        inputType: event.inputType,
      };
    }
    editor.addEventListener('beforeinput', remember);
    return () => editor.removeEventListener('beforeinput', remember);
  }, [draft]);
  useLayoutEffect(() => {
    if (draft.signal.aborted || input.busy) return;
    const editor = field.current?.querySelector('textarea');
    if (!editor) return;
    const previous = document.activeElement;
    const focus = () => {
      editor.focus({ preventScroll: true });
      const range = draft.selection;
      if (range)
        editor.setSelectionRange(range.start, range.end, range.direction);
    };
    focus();
    // A sidebar collapse can restore the old button's focus in this commit.
    const frame = requestAnimationFrame(() => {
      if (
        editor.isConnected &&
        !draft.signal.aborted &&
        !draft.snapshot().busy &&
        (document.activeElement === previous ||
          document.activeElement === document.body)
      )
        focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [draft, input.busy, input.focusRequest]);

  const editable = () => {
    const { busy, restoring } = draft.snapshot();
    return !draft.signal.aborted && !busy && !restoring;
  };
  const selectedModel = input.model ?? input.currentModel;
  const modelWithdrawn =
    !!input.model &&
    input.modelsVerified &&
    !authorizedDraftModel(input.model, input.models);
  const [modelOpenRequest, setModelOpenRequest] = useState(0);
  const readCandidates = useMemo(
    () => createDraftCandidateSource(draft.scope, draft.signal, workspace),
    [draft, workspace],
  );
  const openLocal = (command: 'file' | 'model') => {
    if (command === 'file') attachments.current?.click();
    else setModelOpenRequest((request) => request + 1);
  };
  const trigger = useDraftTriggerMenu(
    field,
    readCandidates,
    (range, item) => {
      if (!editable()) return;
      const current = draft.snapshot();
      if (
        current.text.slice(range.start, range.end) !==
        range.trigger + range.query
      )
        return;
      const editor = field.current?.querySelector('textarea');
      if (!editor) return;
      const value =
        item.kind === 'materials'
          ? '@企业资料/'
          : item.kind === 'file' || item.kind === 'model'
            ? ''
            : item.kind === 'skill'
              ? item.label + ' '
              : '@' + item.label + ' ';
      draft.edit(
        replaceDraftRange(
          current,
          range,
          value,
          item.kind === 'reference'
            ? { target: item.target }
            : item.kind === 'skill'
              ? {
                  skill: {
                    name: item.skill.name,
                    revision: item.skill.revision,
                  },
                }
              : undefined,
        ),
      );
      const end = range.start + value.length;
      draft.selection = { start: end, end, direction: 'none' };
      if (item.kind === 'file' || item.kind === 'model') openLocal(item.kind);
      else {
        draft.focus();
        if (item.kind === 'materials')
          requestAnimationFrame(() => {
            if (editor.isConnected && editable()) trigger.update(editor);
          });
      }
    },
    !input.busy && !input.restoring && !overlay,
  );
  useLayoutEffect(() => {
    const row = controls.current;
    if (!row) return;
    const measure = () => {
      row.removeAttribute('data-model-compact');
      const style = getComputedStyle(row);
      const innerWidth =
        row.getBoundingClientRect().width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const groups = [...row.children]
        .map((child) => child.getBoundingClientRect().width)
        .filter((width) => width > 0);
      const total =
        groups.reduce((sum, width) => sum + width, 0) +
        Math.max(0, groups.length - 1) * parseFloat(style.columnGap);
      row.toggleAttribute('data-model-compact', total > innerWidth);
    };
    const resize = new ResizeObserver(measure);
    resize.observe(row);
    for (const child of row.children) resize.observe(child);
    document.fonts.addEventListener('loadingdone', measure);
    measure();
    return () => {
      resize.disconnect();
      document.fonts.removeEventListener('loadingdone', measure);
    };
  }, [selectedModel, input.modelsLoading, input.models.length, input.failure]);
  const canSend =
    !input.busy &&
    !input.restoring &&
    !modelWithdrawn &&
    (!!input.text.trim() || input.files.length > 0);
  const submit = () => {
    if (!canSend || !editable()) return;
    const editor = field.current?.querySelector('textarea');
    const command = draft.snapshot().text.trim();
    if (command === '/file' || command === '/model') {
      trigger.close();
      draft.edit(editDraftText(draft.snapshot(), ''));
      openLocal(command === '/file' ? 'file' : 'model');
      return;
    }
    if (editor)
      draft.selection = {
        start: editor.selectionStart,
        end: editor.selectionEnd,
        direction: editor.selectionDirection ?? 'none',
      };
    const card = editor?.form;
    send(
      card
        ? {
            height: card.getBoundingClientRect().height,
            modelWidth: card
              .querySelector('[data-draft-model-trigger]')
              ?.getBoundingClientRect().width,
            modelCompact:
              !!controls.current?.hasAttribute('data-model-compact'),
          }
        : undefined,
    );
  };
  return (
    <section
      aria-label="新建对话"
      className={`${css.shell} ${css.draftShell}${overlay ? ` ${css.draftOverlay}` : ''}`}
      data-allrice-session-draft=""
      data-allrice-draft-overlay={overlay ? '' : undefined}
      style={overlay ? undefined : conversationWidthPreference()}
    >
      {input.busy ? (
        <div className={css.scroll}>
          <div
            className={`${css.column} ${css.draftPending}`}
            data-allrice-draft-pending=""
          >
            {input.files.map((file, index) => (
              <span key={index} className={css.draftPendingFile}>
                <IconPaperclipOutlineRegular size={16} />
                {file.name}
              </span>
            ))}
            {input.text.trim() && (
              <PendingMessage className={css.draftPendingText}>
                {input.text}
              </PendingMessage>
            )}
            <span role="status" className={css.draftPendingStatus}>
              {input.checkingReceipt ? '正在核对首条消息…' : '正在发送…'}
            </span>
            {input.checkingReceipt && checkReceipt && (
              <DshButton variant="outline" size="sm" onClick={checkReceipt}>
                核对状态
              </DshButton>
            )}
            {input.checkingReceipt && retireUnrecorded && (
              <DshButton
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setRetirementNotice(0);
                  void retireUnrecorded()?.catch(() => {
                    if (
                      !draft.signal.aborted &&
                      draft.snapshot().checkingReceipt
                    )
                      setRetirementNotice((sequence) => sequence + 1);
                  });
                }}
              >
                撤销尚未受理的提交
              </DshButton>
            )}
          </div>
        </div>
      ) : (
        renderGuide({
          target: draft.scope,
          signal: draft.signal,
          name: draft.name,
          current: editable,
          insert(text) {
            if (!editable()) return;
            const previous = draft.snapshot().text;
            draft.patch({ text: previous ? previous + '\n' + text : text });
            field.current
              ?.querySelector('textarea')
              ?.focus({ preventScroll: true });
          },
        })
      )}
      {input.checkingReceipt && retirementNotice > 0 && (
        <Toast
          key={retirementNotice}
          text={accountPromptRetirementNotice}
          onDone={() => setRetirementNotice(0)}
        />
      )}
      <div className={css.draftDockSeat}>
        <div className={`${css.column} ${css.draftDock}`}>
          {input.validationError && (
            <Notice tone="danger">{input.validationError}</Notice>
          )}
          {modelWithdrawn && (
            <Notice tone="danger">所选模型已不可用，请重新选择。</Notice>
          )}
          {input.failure && (
            <Notice tone={input.failure === 'check' ? 'neutral' : 'danger'}>
              {input.failure === 'check'
                ? '暂时无法确认会话是否已创建。'
                : input.failure === 'retry-create'
                  ? '仍未确认会话创建结果。可以重试原请求。'
                  : input.failure === 'create'
                    ? '暂时无法创建会话。可以重试。'
                    : '暂时无法发送首条消息。可以重试。'}
            </Notice>
          )}
          <Frame
            className={css.draftFrame}
            aria-busy={input.busy}
            style={{
              minBlockSize: input.busy
                ? input.submittedGeometry?.height
                : undefined,
            }}
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            {!input.busy && input.files.length > 0 && (
              <ul className={css.draftFiles}>
                {input.files.map((file, index) => (
                  <li key={index}>
                    <DshButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`移除附件 ${file.name}`}
                      onClick={() =>
                        draft.patch({
                          files: input.files.filter((_, i) => i !== index),
                        })
                      }
                    >
                      {file.name} ×
                    </DshButton>
                  </li>
                ))}
              </ul>
            )}
            <div className={css.draftEditor} data-input-scroll="" ref={field}>
              <div className={css.draftGrow}>
                <DshTextarea
                  data-composer-input=""
                  aria-label="写下第一条消息"
                  placeholder={composerPlaceholder}
                  name="draft"
                  autoComplete="off"
                  rows={1}
                  value={input.busy ? '' : input.text}
                  readOnly={input.busy || input.restoring}
                  onChange={(event) => {
                    if (!editable()) return;
                    const editor = event.currentTarget;
                    const change = beforeEdit.current;
                    beforeEdit.current = undefined;
                    draft.edit(
                      editDraftText(draft.snapshot(), editor.value, change),
                    );
                    if (composingUntil.current !== Infinity)
                      trigger.update(editor);
                  }}
                  onSelect={(event) => {
                    if (editable() && composingUntil.current !== Infinity)
                      trigger.update(event.currentTarget);
                  }}
                  onBlur={trigger.blur}
                  onCompositionStart={() => {
                    composingUntil.current = Infinity;
                    trigger.close();
                  }}
                  onCompositionEnd={(event) => {
                    composingUntil.current = Date.now() + 10;
                    trigger.update(event.currentTarget);
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.nativeEvent.isComposing ||
                      event.keyCode === 229 ||
                      Date.now() < composingUntil.current
                    )
                      return;
                    if (
                      (event.metaKey || event.ctrlKey) &&
                      event.key.toLowerCase() === 'z'
                    ) {
                      event.preventDefault();
                      trigger.close();
                      draft.undo(event.shiftKey);
                      return;
                    }
                    if (trigger.key(event)) return;
                    if (
                      event.key === 'Enter' &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229 &&
                      Date.now() >= composingUntil.current
                    ) {
                      event.preventDefault();
                      submit();
                    }
                  }}
                />
                <span
                  className={css.draftPlaceholder}
                  data-composer-placeholder=""
                  data-draft-composer-placeholder=""
                  aria-hidden
                >
                  {composerPlaceholder}
                </span>
              </div>
              {trigger.menu}
            </div>
            <div className={css.draftControls} ref={controls}>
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
              <div className={css.draftTools}>
                <DshButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-composer-action="attach"
                  aria-label="添加附件"
                  disabled={input.busy || input.restoring}
                  onClick={() => attachments.current?.click()}
                >
                  <IconPlusOutlineMedium size={14} />
                </DshButton>
              </div>
              <div className={css.draftTrailing}>
                <ModelPicker
                  selected={selectedModel}
                  models={input.models}
                  loading={input.modelsLoading}
                  unavailable={!input.modelsVerified && !input.modelsLoading}
                  disabled={input.busy || input.restoring === true}
                  openRequest={modelOpenRequest}
                  onSelect={(model) => {
                    if (editable()) draft.patch({ model });
                  }}
                />
                {input.failure ? (
                  <DshButton type="submit" size="sm" disabled={!canSend}>
                    {input.failure === 'check'
                      ? '核对状态'
                      : input.failure === 'retry-create'
                        ? '重试原请求'
                        : '重试'}
                  </DshButton>
                ) : (
                  <DshButton
                    type="submit"
                    variant="primary"
                    data-composer-action="send"
                    aria-label="发送消息"
                    disabled={!canSend}
                  >
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                      <path
                        d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
                        fill="currentColor"
                      />
                    </svg>
                  </DshButton>
                )}
              </div>
            </div>
          </Frame>
        </div>
      </div>
    </section>
  );
}
