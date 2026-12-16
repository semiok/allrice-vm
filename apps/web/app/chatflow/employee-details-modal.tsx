'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { ReferenceSelection } from '@allrice/contracts';
import {
  StatusNotice,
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
import memoryCss from './employee-memory-entry.module.css';

interface DetailsSubview {
  layout?: 'fixed-list';
  backIconLabel?: string;
  title: string;
  onBack: () => void;
  opener?: HTMLElement | null;
  onDismiss?: () => void;
}

const SubviewContext = createContext<{
  outlet: HTMLDivElement | null;
  setSubview: (view?: DetailsSubview) => void;
} | null>(null);

let captureOpener: ((opener: HTMLElement) => void) | undefined;

export function closeEmployeeDetailsForHandoff(close: () => void) {
  // The sidebar may wrap close for its mobile layout. Capture the opener
  // only while the source dialog is being dismissed for the handoff.
  let opener: HTMLElement | undefined;
  const previous = captureOpener;
  captureOpener = (element) => {
    opener = element;
  };
  try {
    close();
    return opener;
  } finally {
    captureOpener = previous;
  }
}

export function saveEmployeeDetailsOpener(opener?: HTMLElement) {
  if (opener) captureOpener?.(opener);
}

export function EmployeeDetailsSubview({
  layout,
  backIconLabel,
  title,
  onBack,
  onDismiss,
  opener,
  children,
}: DetailsSubview & { children: ReactNode }) {
  const host = useContext(SubviewContext);
  const setSubview = host?.setSubview;
  useLayoutEffect(() => {
    if (!setSubview) return;
    setSubview({ layout, backIconLabel, title, onBack, opener, onDismiss });
    return () => setSubview();
  }, [setSubview, layout, backIconLabel, title, onBack, opener, onDismiss]);
  return host?.outlet ? createPortal(children, host.outlet) : null;
}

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
  const subviewBack = useRef<HTMLButtonElement>(null);
  const previousSubview = useRef<DetailsSubview>(undefined);
  const [subview, setSubview] = useState<DetailsSubview>();
  const [outlet, setOutlet] = useState<HTMLDivElement | null>(null);
  const subviewHost = useMemo(() => ({ outlet, setSubview }), [outlet]);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const editing = !!onBack;
  const fixedList = subview?.layout === 'fixed-list';
  const dismissLayer = subview?.onDismiss ?? subview?.onBack ?? onClose;
  const setLayer = useEmployeeDialogLayer(() => {
    if (!closeDisabled) dismissLayer();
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
  useLayoutEffect(() => {
    if (subview) subviewBack.current?.focus({ preventScroll: true });
    else {
      const opener = previousSubview.current?.opener;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    }
    previousSubview.current = subview;
  }, [subview]);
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
          else dismissLayer();
        }}
      >
        <DialogContent
          aria-modal="true"
          aria-label={subview?.title ?? ariaLabel}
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
          <div className={fixedList ? memoryCss.listFrame : css.dialogContents}>
            <DialogHeader
              className={
                fixedList
                  ? `${css.dialogHeader} ${css.fixedListHeader}`
                  : css.dialogHeader
              }
            >
              {subview && !subview.backIconLabel ? (
                <Button
                  ref={subviewBack}
                  type="button"
                  variant="ghost"
                  aria-label="返回员工详情"
                  startIcon={<IconChevronLeftOutlineRegular size={16} />}
                  onClick={() => subview.onBack()}
                >
                  返回
                </Button>
              ) : subview || onBack ? (
                <IconButton
                  ref={subview ? subviewBack : dismiss}
                  aria-label={subview?.backIconLabel ?? '返回员工详情'}
                  disabled={closeDisabled}
                  onClick={subview ? () => subview.onBack() : onBack}
                >
                  <IconChevronLeftOutlineRegular size={16} />
                </IconButton>
              ) : null}
              <DialogTitle className={css.dialogTitle}>
                {subview?.title ?? title}
              </DialogTitle>
              {!onBack && (
                <IconButton
                  ref={dismiss}
                  aria-label="关闭"
                  disabled={closeDisabled}
                  onClick={subview?.onDismiss ?? onClose}
                >
                  <IconCloseOutlineRegular size={16} />
                </IconButton>
              )}
            </DialogHeader>
            {form ? (
              children
            ) : (
              <DialogBody
                className={
                  fixedList
                    ? `${css.dialogBody} ${css.fixedListBody}`
                    : css.dialogBody
                }
              >
                <SubviewContext.Provider value={subviewHost}>
                  <div
                    hidden={!!subview}
                    style={subview ? undefined : { display: 'contents' }}
                  >
                    {children}
                  </div>
                  <div
                    ref={setOutlet}
                    hidden={!subview}
                    className={fixedList ? css.fixedListOutlet : undefined}
                  />
                </SubviewContext.Provider>
              </DialogBody>
            )}
          </div>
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
      {description && <StatusNotice tone="danger">{description}</StatusNotice>}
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
      <Button
        variant="outline"
        className={css.back}
        startIcon={<IconChevronLeftOutlineRegular size={16} />}
        onClick={onBack}
      >
        返回员工详情
      </Button>
      {current?.failed ? (
        <>
          <StatusNotice tone="danger">
            无法读取该版本的参考资料。资料可能已停用或当前无权访问。
          </StatusNotice>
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
        <StatusNotice>正在读取参考资料…</StatusNotice>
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
