'use client';

import { useLayoutEffect, type MutableRefObject, type RefObject } from 'react';
import { shouldSubmitComposerKey } from '../../lib/chatflow/composer-keyboard';
import { PendingAttachmentRail } from './attachment-components';
import type { PendingAttachment } from './chatflow-types';
import { resizeComposerTextarea } from './chatflow-utils';
import styles from './dsh-saas.module.css';

export function ChatComposerInput({
  employeeName,
  busy,
  composerInput,
  composing,
  draft,
  pendingAttachments,
  onDraftChange,
  onOpenAttachment,
  onRemoveAttachment,
  onRetryAttachment,
  onUploadAttachments,
  onSubmit,
  onInputError,
}: {
  employeeName: string;
  busy: boolean;
  composerInput: RefObject<HTMLTextAreaElement | null>;
  composing: MutableRefObject<boolean>;
  draft: string;
  pendingAttachments: PendingAttachment[];
  onDraftChange: (draft: string) => void;
  onOpenAttachment: (attachment: PendingAttachment) => void;
  onRemoveAttachment: (attachment: PendingAttachment) => void;
  onRetryAttachment: (attachment: PendingAttachment) => void;
  onUploadAttachments: (files: File[]) => void;
  onSubmit: (modified: boolean) => void;
  onInputError?: (message: string) => void;
}) {
  useLayoutEffect(() => {
    resizeComposerTextarea(composerInput.current);
  }, [composerInput, draft]);
  return (
    <>
      {' '}
      {pendingAttachments.length ? (
        <PendingAttachmentRail
          attachments={pendingAttachments}
          disabled={busy}
          onOpen={onOpenAttachment}
          onRemove={onRemoveAttachment}
          onRetry={onRetryAttachment}
        />
      ) : null}
      <textarea
        aria-label={`给 ${employeeName} 的消息`}
        className={styles.composerInput}
        disabled={busy}
        onChange={(event) => {
          onDraftChange(event.target.value);
        }}
        onCompositionEnd={() => {
          window.setTimeout(() => {
            composing.current = false;
          }, 10);
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onKeyDown={(event) => {
          if (
            !shouldSubmitComposerKey(
              {
                key: event.key,
                shiftKey: event.shiftKey,
                repeat: event.repeat,
                nativeIsComposing: event.nativeEvent.isComposing,
                nativeKeyCode: event.nativeEvent.keyCode,
              },
              composing.current,
            )
          )
            return;
          if (event.altKey || (event.ctrlKey && event.metaKey)) return;
          event.preventDefault();
          onSubmit(event.ctrlKey !== event.metaKey);
        }}
        onPaste={(event) => {
          if (busy) return;
          const files = [...event.clipboardData.files];
          if (!files.length) return;
          event.preventDefault();
          const pasted = event.clipboardData.getData('text/plain');
          if (pasted) {
            const { selectionStart, selectionEnd } = event.currentTarget;
            onDraftChange(
              draft.slice(0, selectionStart) +
                pasted +
                draft.slice(selectionEnd),
            );
            const caret = selectionStart + pasted.length;
            requestAnimationFrame(() =>
              composerInput.current?.setSelectionRange(caret, caret),
            );
          }
          onUploadAttachments(files);
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files'))
            event.preventDefault();
        }}
        onDrop={(event) => {
          event.preventDefault();
          if (
            [...event.dataTransfer.items].some(
              (item) => item.webkitGetAsEntry?.()?.isDirectory,
            )
          ) {
            onInputError?.('不能添加文件夹，请粘贴或拖入图片。');
            return;
          }
          onUploadAttachments([...event.dataTransfer.files]);
        }}
        placeholder={`继续和 ${employeeName} 工作…`}
        rows={2}
        ref={composerInput}
        value={draft}
      />
    </>
  );
}
