'use client';

import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@allrice/ui/workbench';
import {
  CodeBlock,
  FileTypeIcon,
  IconDownloadOutlineRegular,
  IconEllipsisOutlineRegular,
  IconRefreshOutlineRegular,
  PathLabel,
  Tooltip,
  languageForPath,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { searchResultDocument } from '../../lib/chatflow/document-reader-model';
import { documentTextWindows } from '../../lib/chatflow/document-text-window';
import { AssistantMarkdown } from './assistant-markdown';
import native from './dsh-upstream/document/TextPreview.module.css';
import styles from './document-reader.module.css';
import { FontNotice } from './dsh-upstream/document/office/FontNotice';
import { zh as officeZh } from './dsh-upstream/document/office/locales';
import { DocumentToolbarButton } from './document-preview-controls';

function DocumentIdentity({ title, id }: { title: string; id?: string }) {
  const identity = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);

  // Only material and delivery details supply an id. Follow PathLabel's
  // own fit decision, including changes after the PDF viewport mounts.
  useLayoutEffect(() => {
    if (!id) return;
    const label = identity.current?.querySelector('[data-path-label]');
    if (!label) return;
    const sync = () => setClipped(label.hasAttribute('data-path-clipped'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(label, { attributeFilter: ['data-path-clipped'] });
    return () => observer.disconnect();
  }, [id]);

  function returnFocus() {
    // An explicit Dialog target must respect focus already moved elsewhere.
    const active = document.activeElement;
    if (active && active !== document.body && !dialog.current?.contains(active))
      return false;

    // Rotation can make PathLabel fit. The download control follows it in
    // this file's toolbar and remains available without adding a tab stop.
    const toolbar = identity.current?.closest('header');
    const target = toolbar?.querySelector<HTMLElement>(
      '[data-path-label][data-path-clipped][tabindex="0"], [aria-label="下载"]',
    );
    return target &&
      target.tabIndex >= 0 &&
      !target.matches(':disabled') &&
      !target.closest('[inert], [hidden]') &&
      target.getClientRects().length &&
      getComputedStyle(target).visibility === 'visible'
      ? target
      : false;
  }

  const reveal = !!id && clipped;
  return (
    <div className={styles.identity} ref={identity}>
      <FileTypeIcon path={title} size={id ? 28 : 20} />
      <PathLabel
        id={id}
        path={title}
        className={styles.name}
        {...(reveal && {
          role: 'button',
          tabIndex: 0,
          'aria-haspopup': 'dialog',
          onClick: () => setOpen(true),
          onKeyDown(event) {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.currentTarget.click();
            }
          },
        })}
      />
      {id && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent ref={dialog} size="compact" finalFocus={returnFocus}>
            <DialogHeader>
              <DialogTitle>文件名</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>{title}</DialogDescription>
            </DialogBody>
            <DialogFooter>
              <Button onClick={() => setOpen(false)}>关闭</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/** DSH primitives and preview chrome; Allrice only supplies scoped file actions. */
export function DocumentToolbar(props: {
  title: string;
  downloadUrl?: string;
  onDownload?: () => void;
  actions: MenuEntry[];
  onAction: (id: string) => void;
  children?: ReactNode;
  quickActions?: ReactNode;
  trailingActions?: ReactNode;
  missingFonts?: readonly string[];
  delivery?: boolean;
  description?: string;
  beforeActions?: ReactNode;
}) {
  const titleId = useId();
  const fileDescription = props.delivery ? titleId : undefined;
  const [open, setOpen] = useState(false);
  const refresh = props.actions.find(
    (action) => action.id === 'refresh' && 'label' in action,
  );
  const refreshLabel =
    refresh && 'label' in refresh && typeof refresh.label === 'string'
      ? refresh.label
      : '刷新文件';
  const menuActions = props.actions.filter((action) => action.id !== 'refresh');
  const hasMenuActions = menuActions.some((action) => 'label' in action);
  return (
    <header
      className={`${native.header} ${styles.toolbar} ${props.delivery ? styles.deliveryToolbar : ''}`}
      aria-label="文件操作"
    >
      <DocumentIdentity title={props.title} id={fileDescription} />
      {props.description && (
        <p className={styles.materialPurpose}>{props.description}</p>
      )}
      {props.beforeActions}
      <div className={styles.controls}>
        {props.children}
        {refresh && 'label' in refresh && (
          <Tooltip label={refreshLabel} side="bottom" delayMs={500} portal>
            <DocumentToolbarButton
              aria-label={refreshLabel}
              disabled={refresh.disabled}
              onClick={() => {
                setOpen(false);
                props.onAction(refresh.id);
              }}
            >
              <IconRefreshOutlineRegular size={16} />
            </DocumentToolbarButton>
          </Tooltip>
        )}
        {props.quickActions}
        <FontNotice
          key={props.downloadUrl}
          fonts={props.missingFonts ?? []}
          t={(key, params) =>
            Object.entries(params ?? {}).reduce(
              (text, [name, value]) =>
                text.replaceAll(`{${name}}`, String(value)),
              officeZh[key] as string,
            )
          }
        />
        <Tooltip label="下载" side="bottom" delayMs={500} portal>
          {props.onDownload ? (
            <DocumentToolbarButton
              onClick={props.onDownload}
              aria-label="下载"
              aria-describedby={fileDescription}
            >
              <IconDownloadOutlineRegular size={16} />
            </DocumentToolbarButton>
          ) : (
            <a
              className={styles.download}
              href={props.downloadUrl}
              download
              aria-label="下载"
              aria-describedby={fileDescription}
            >
              <IconDownloadOutlineRegular size={16} />
            </a>
          )}
        </Tooltip>
        {props.trailingActions}
        {hasMenuActions && (
          <DropdownMenu open={open} onOpenChange={setOpen}>
            <Tooltip
              label="更多文件操作"
              side="bottom"
              delayMs={500}
              disabled={open}
              portal
            >
              <span>
                <DropdownMenuTrigger
                  render={
                    <DocumentToolbarButton aria-label="更多文件操作">
                      <IconEllipsisOutlineRegular size={16} />
                    </DocumentToolbarButton>
                  }
                />
              </span>
            </Tooltip>
            <DropdownMenuContent align="end">
              {menuActions.map((action, index) =>
                'label' in action ? (
                  <DropdownMenuItem
                    key={action.id}
                    disabled={action.disabled}
                    onClick={() => {
                      setOpen(false);
                      props.onAction(action.id);
                    }}
                  >
                    {action.label}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuSeparator key={`sep-${index}`} />
                ),
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </header>
  );
}

export const DocumentText = memo(function DocumentText(props: {
  text: string;
  fileName: string;
  mediaType: string;
  source?: boolean;
  toolResult?: boolean;
  streaming?: boolean;
  active?: boolean;
  pagination?: {
    firstPage: number;
    fromEnd?: boolean;
    busy: boolean;
    previous?: () => void;
    next?: (pages: number) => void;
  };
}) {
  const { search, language, pages, text } = useMemo(() => {
    const search = props.toolResult ? searchResultDocument(props.text) : null;
    let text = !props.source && search ? search.body : props.text;
    let language = languageForPath(props.fileName);
    if (props.source || (props.mediaType === 'application/json' && !search)) {
      try {
        text = JSON.stringify(JSON.parse(props.text), null, 2);
        language = 'json';
      } catch {
        /* Partial pages and plain text stay unchanged. */
      }
    }
    return { search, language, text, pages: documentTextWindows(text) };
  }, [
    props.text,
    props.fileName,
    props.mediaType,
    props.source,
    props.toolResult,
  ]);
  const [selection, setSelection] = useState<{ text: string; index: number }>();
  const index = Math.min(
    selection?.text === text
      ? selection.index
      : props.pagination?.fromEnd
        ? pages.length - 1
        : 0,
    pages.length - 1,
  );
  const paginated = pages.length > 1 || !!props.pagination;
  const rendered =
    !props.source && (props.mediaType === 'text/markdown' || !!search);
  // Keep the page selection, but remove hidden token/Markdown nodes.
  if (props.active === false) return null;
  return (
    <section
      className={styles.text}
      data-document-text={rendered ? 'rendered' : 'source'}
      aria-label={props.source ? '源文本' : '文件正文'}
    >
      {paginated && (
        <nav className={styles.pagination} aria-label="文本分页">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={styles.pageButton}
            disabled={
              props.pagination?.busy || (!index && !props.pagination?.previous)
            }
            onClick={() =>
              index
                ? setSelection({ text, index: index - 1 })
                : props.pagination?.previous?.()
            }
          >
            上一页
          </Button>
          <span>第 {(props.pagination?.firstPage ?? 1) + index} 页</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={styles.pageButton}
            disabled={
              props.pagination?.busy ||
              (index === pages.length - 1 && !props.pagination?.next)
            }
            onClick={() =>
              index < pages.length - 1
                ? setSelection({ text, index: index + 1 })
                : props.pagination?.next?.(pages.length)
            }
          >
            {props.pagination?.busy ? '正在加载…' : '下一页'}
          </Button>
        </nav>
      )}
      {search && !props.source ? (
        <p className={styles.sourceNotice}>搜索资料 · {search.query}</p>
      ) : null}
      {rendered ? (
        <AssistantMarkdown
          text={pages[index]!}
          allowRemoteImages
          streaming={props.streaming}
        />
      ) : (
        <CodeBlock
          className={styles.code}
          code={pages[index]!}
          streaming={props.streaming}
          lang={language}
          lineNumbers
          wrap={props.source ? undefined : true}
          copyLabel={paginated ? '复制本页' : '复制文本'}
          copiedLabel="已复制"
          toolbarLabels={{
            codeLabel: '代码',
            wrapLabel: '自动换行',
            unwrapLabel: '取消换行',
          }}
        />
      )}
    </section>
  );
});
