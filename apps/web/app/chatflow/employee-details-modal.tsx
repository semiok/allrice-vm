'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { ReferenceSelection } from '@allrice/contracts';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { NativeDocumentPreview } from './native-document-preview';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
import { DocumentToolbar } from './document-reader';
import {
  workbenchJson,
  parseArtifactPreview,
  type ArtifactPreview,
} from '../../lib/chatflow/workbench-model';
import css from './employee-profile-details.module.css';

export function EmployeeDetailsModal({
  ariaLabel,
  title,
  onClose,
  onBack,
  closeDisabled,
  focusEditor,
  size,
  children,
  form,
}: {
  ariaLabel: string;
  title: string;
  onClose: () => void;
  onBack?: () => void;
  closeDisabled: boolean;
  focusEditor: boolean;
  size: 'default' | 'wide';
  children: ReactNode;
  form?: boolean;
}) {
  const portal = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const editing = !!onBack;
  const setLayer = useEmployeeDialogLayer(() => {
    if (!closeDisabled) onClose();
  });
  const setPopup = useCallback(
    (node: HTMLDivElement | null) => {
      popup.current = node;
      setLayer(node);
    },
    [setLayer],
  );
  useLayoutEffect(() => {
    const dialog = popup.current;
    if (!dialog) return;
    const target = focusEditor
      ? dialog.querySelector<HTMLElement>('[data-employee-name]')
      : dismiss.current;
    target?.focus({ preventScroll: true });
  }, [editing, focusEditor]);
  return (
    <>
      <div ref={portal} />
      <Dialog
        open
        disablePointerDismissal={closeDisabled}
        onOpenChange={(open, event) => {
          if (open) return;
          if (closeDisabled || ignoreEscape(event.reason, event.event))
            event.cancel();
          else onClose();
        }}
      >
        <DialogContent
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={undefined}
          ref={setPopup}
          container={portal}
          size={size}
          initialFocus={() =>
            (focusEditor
              ? popup.current?.querySelector<HTMLElement>(
                  '[data-employee-name]',
                )
              : dismiss.current) ?? true
          }
        >
          <DialogHeader className={css.dialogHeader}>
            {onBack && (
              <IconButton
                ref={dismiss}
                aria-label="返回员工详情"
                disabled={closeDisabled}
                onClick={onBack}
              >
                <IconChevronLeftOutlineRegular size={16} />
              </IconButton>
            )}
            <DialogTitle className={css.dialogTitle}>{title}</DialogTitle>
            {!onBack && (
              <IconButton ref={dismiss} aria-label="关闭" onClick={onClose}>
                <IconCloseOutlineRegular size={16} />
              </IconButton>
            )}
          </DialogHeader>
          {form ? (
            children
          ) : (
            <DialogBody className={css.dialogBody}>{children}</DialogBody>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function EmployeeDetailsRetry({
  onRetry,
  description,
  editor,
}: {
  onRetry: () => void;
  description?: string;
  editor?: boolean;
}) {
  return (
    <div className={css.retryDetails}>
      {description && <p role="alert">{description}</p>}
      <Button variant="outline" onClick={onRetry}>
        {editor ? '重新读取详情' : '重新读取'}
      </Button>
    </div>
  );
}

export function EmployeeDetailsArchiveAction({
  onArchive,
}: {
  onArchive: () => void;
}) {
  return (
    <div className={css.personaArchive}>
      <Button
        variant="outline"
        className={css.archiveAction}
        onClick={onArchive}
      >
        归档这个员工
      </Button>
    </div>
  );
}

/** Preview the pinned revision through the existing ACL-aware file endpoints.
 * This deliberately reuses the document renderer, not the editable library. */
export function EmployeeReferencePreview({
  reference,
  workspaceId,
  headers,
  onBack,
  endpointBase,
}: {
  reference: ReferenceSelection;
  workspaceId: string;
  headers: Record<string, string>;
  onBack: () => void;
  endpointBase?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    preview?: ArtifactPreview;
    failed?: boolean;
  }>();
  const base = `${endpointBase ?? '/api/v1/references/revisions'}/${encodeURIComponent(reference.revisionId)}`;
  const query = `?workspaceId=${encodeURIComponent(workspaceId)}`;
  const key = `${workspaceId}/${reference.revisionId}/${attempt}`;
  const current = result?.key === key ? result : undefined;
  const readFailed = useCallback(() => setResult({ key, failed: true }), [key]);
  useEffect(() => {
    const controller = new AbortController();
    void workbenchJson(base + '/preview' + query, headers, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(parseArtifactPreview)
      .then((preview) => {
        if (!controller.signal.aborted) setResult({ key, preview });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ key, failed: true });
      });
    return () => controller.abort();
  }, [base, query, headers, key]);
  return (
    <section className={css.preview} aria-label="参考资料预览">
      <Button variant="outline" className={css.back} onClick={onBack}>
        ← 返回员工详情
      </Button>
      {current?.failed ? (
        <>
          <p role="alert">
            无法读取该版本的参考资料。资料可能已停用或当前无权访问。
          </p>
          <Button
            variant="outline"
            type="button"
            className={css.retry}
            onClick={() => setAttempt((value) => value + 1)}
          >
            重新读取
          </Button>
        </>
      ) : !current?.preview ? (
        <p role="status">正在读取参考资料…</p>
      ) : (
        <>
          <DocumentToolbar
            title={reference.fileName}
            downloadUrl={base + '/download' + query}
            actions={[{ id: 'refresh', label: '刷新预览' }]}
            onAction={() => setAttempt((value) => value + 1)}
          >
            <span>v{reference.revision}</span>
          </DocumentToolbar>
          <div className={css.previewContent}>
            <NativeDocumentPreview
              preview={current.preview}
              fileName={reference.fileName}
              pageUrl={base + '/preview' + query}
              headers={headers}
              onReadFailure={readFailed}
            />
          </div>
          <p className={css.hint}>
            查看此员工引用的固定版本 v{reference.revision}。
          </p>
        </>
      )}
    </section>
  );
}
