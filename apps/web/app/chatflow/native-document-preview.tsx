'use client';
import { StatusNotice } from './workbench-panel-alert';
import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  parseArtifactPreview,
  workbenchJson,
  type ArtifactPreview,
  type TextPreview,
} from '../../lib/chatflow/workbench-model';
import { DocumentText } from './document-reader';
import { previewExtension } from '../../lib/chatflow/document-preview-policy';
import { NativeImagePreview } from './native-image-preview';
import { NativeExcelPreview } from './native-excel-preview';
import { NativeHtmlPreview } from './native-html-preview';
import { OfficePreview } from './office-preview';
import { DocumentPreviewLoading } from './document-preview-controls';
const noHeaders: Record<string, string> = {};
const loadPdfPreview = () => import('./native-pdf-preview');
const NativePdfPreview = lazy(() =>
  loadPdfPreview().then(({ NativePdfPreview }) => ({
    default: NativePdfPreview,
  })),
);

export function preloadNativePdfPreview(fileName: string, mediaType = '') {
  if (
    !['pdf', 'doc', 'docx', 'ppt', 'pptx'].includes(
      previewExtension(fileName, mediaType),
    )
  )
    return;
  // PDF.js and its embedded Worker source are shipped in the same native asset.
  void loadPdfPreview()
    .then(({ preloadNativePdf }) => preloadNativePdf())
    .catch(() => {});
}
export type DocumentPreviewPageReader = (
  page: { source: true; offset?: number },
  signal: AbortSignal,
) => Promise<ArtifactPreview>;
export function hasSourcePreview(preview: ArtifactPreview | null) {
  return (
    preview?.kind === 'text' ||
    preview?.kind === 'html' ||
    (preview?.kind === 'image' && preview.mediaType === 'image/svg+xml') ||
    (preview?.kind === 'spreadsheet' && ['csv', 'tsv'].includes(preview.format))
  );
}
export function hasNativeViewport(preview: ArtifactPreview | null) {
  return (
    preview &&
    ['pdf', 'office', 'spreadsheet', 'html', 'image'].includes(preview.kind)
  );
}
export const NativeDocumentPreview = memo(function NativeDocumentPreview({
  preview,
  fileName,
  pageUrl,
  readPage,
  headers = noHeaders,
  source = false,
  interactive = false,
  toolResult = false,
  active = true,
  onReadFailure,
  heading,
  footer,
  imageHorizontalInset,
}: {
  preview: ArtifactPreview;
  fileName: string;
  pageUrl?: string;
  readPage?: DocumentPreviewPageReader;
  headers?: Record<string, string>;
  source?: boolean;
  interactive?: boolean;
  toolResult?: boolean;
  active?: boolean;
  onReadFailure?: () => void;
  heading?: ReactNode;
  footer?: ReactNode;
  imageHorizontalInset?: number;
}) {
  const [sourceState, setSourceState] = useState<{
    key: string;
    page?: TextPreview;
    error: string;
  }>({ key: '', error: '' });
  const completedSourceKeyRef = useRef('');
  const onReadFailureRef = useRef(onReadFailure);
  onReadFailureRef.current = onReadFailure;
  const sourceNeeded =
    source && preview.kind !== 'text' && hasSourcePreview(preview);
  const sourceKey = sourceNeeded
    ? `${fileName}\0${pageUrl ?? ''}\0${preview.kind}`
    : '';
  const sourcePage =
    sourceState.key === sourceKey ? sourceState.page : undefined;
  const error = sourceState.key === sourceKey ? sourceState.error : '';
  useEffect(() => {
    if (!sourceNeeded || (!pageUrl && !readPage)) {
      completedSourceKeyRef.current = '';
      setSourceState({ key: '', error: '' });
      return;
    }
    if (!active) return;
    if (completedSourceKeyRef.current === sourceKey) return;
    const controller = new AbortController();
    setSourceState((prev) =>
      prev.key === sourceKey && !prev.error && !prev.page
        ? prev
        : { key: sourceKey, error: '' },
    );
    void (
      readPage
        ? readPage({ source: true }, controller.signal)
        : workbenchJson(`${pageUrl}&source=1`, headers, {
            signal: controller.signal,
          })
    )
      .then(parseArtifactPreview)
      .then((value) => {
        if (controller.signal.aborted) return;
        if (value.kind !== 'text')
          throw Error(
            value.kind === 'download_only' ? value.reason : '源文本不可用',
          );
        completedSourceKeyRef.current = sourceKey;
        setSourceState({ key: sourceKey, page: value, error: '' });
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          completedSourceKeyRef.current = '';
          setSourceState({
            key: sourceKey,
            error: e instanceof Error ? e.message : '源文本读取失败',
          });
          onReadFailureRef.current?.();
        }
      });
    return () => controller.abort();
  }, [active, sourceNeeded, sourceKey, pageUrl, readPage, headers]);
  if (sourceNeeded) {
    if (error) return <StatusNotice tone="danger">{error}</StatusNotice>;
    return sourcePage ? (
      <PagedDocumentText
        key={pageUrl}
        initial={sourcePage}
        fileName={fileName}
        pageUrl={pageUrl}
        readPage={readPage}
        headers={headers}
        active={active}
        onReadFailure={onReadFailure}
        source
      />
    ) : (
      <DocumentPreviewLoading label="正在读取源文本…" />
    );
  }
  if (preview.kind === 'text')
    return (
      <PagedDocumentText
        key={pageUrl}
        initial={preview}
        fileName={fileName}
        pageUrl={pageUrl}
        readPage={readPage}
        headers={headers}
        source={source}
        toolResult={toolResult}
        active={active}
        onReadFailure={onReadFailure}
      />
    );
  if (preview.kind === 'spreadsheet')
    return (
      <NativeExcelPreview base64={preview.base64} format={preview.format} />
    );
  if (preview.kind === 'html')
    return (
      <NativeHtmlPreview base64={preview.base64} interactive={interactive} />
    );
  if (preview.kind === 'pdf')
    return (
      <Suspense
        fallback={<DocumentPreviewLoading label="正在加载 PDF 预览…" />}
      >
        <NativePdfPreview
          base64={preview.base64}
          heading={heading}
          footer={footer}
        />
      </Suspense>
    );
  if (preview.kind === 'image')
    return (
      <NativeImagePreview
        src={`data:${preview.mediaType};base64,${preview.base64}`}
        alt={fileName}
        horizontalInset={imageHorizontalInset}
      />
    );
  if (preview.kind === 'office') return <OfficePreview preview={preview} />;
  if (preview.kind === 'download_only')
    return <StatusNotice>{preview.reason}</StatusNotice>;
  return null;
});
function PagedDocumentText({
  initial,
  fileName,
  pageUrl,
  readPage,
  headers,
  source,
  toolResult,
  active,
  onReadFailure,
}: {
  initial: TextPreview;
  fileName: string;
  pageUrl?: string;
  readPage?: DocumentPreviewPageReader;
  headers: Record<string, string>;
  source?: boolean;
  toolResult?: boolean;
  active: boolean;
  onReadFailure?: () => void;
}) {
  const [current, setCurrent] = useState({
    page: initial,
    firstPage: 1,
    fromEnd: false,
    history: [] as { offset: number; firstPage: number }[],
  });
  const { page, firstPage, history, fromEnd } = current;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    setCurrent({ page: initial, firstPage: 1, fromEnd: false, history: [] });
    setError('');
    setBusy(false);
    return () => request.current?.abort();
  }, [initial, pageUrl, readPage, headers]);
  async function load(direction: 'previous' | 'next', displayedPages = 0) {
    if ((!pageUrl && !readPage) || busy) return;
    const previous = history.at(-1);
    if (direction === 'previous' && !previous) return;
    if (direction === 'next' && (page.eof !== false || !page.lines)) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const nextOffset =
        direction === 'previous'
          ? previous!.offset
          : (page.offset ?? 1) + page.lines!;
      const next = parseArtifactPreview(
        await (readPage
          ? readPage({ source: true, offset: nextOffset }, controller.signal)
          : workbenchJson(`${pageUrl}&source=1&offset=${nextOffset}`, headers, {
              signal: controller.signal,
            })),
      );
      if (controller.signal.aborted) return;
      if (next.kind !== 'text')
        throw Error(
          next.kind === 'download_only' ? next.reason : '文本分页读取失败',
        );
      if (next.offset !== nextOffset) throw Error('文本版本已变化，请刷新预览');
      // Keep only one authenticated read in memory and one small display page
      // in the DOM. Back navigation re-reads the same immutable version.
      setCurrent({
        page: next,
        firstPage:
          direction === 'previous'
            ? previous!.firstPage
            : firstPage + displayedPages,
        fromEnd: direction === 'previous',
        history:
          direction === 'previous'
            ? history.slice(0, -1)
            : [...history, { offset: page.offset ?? 1, firstPage }],
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(error instanceof Error ? error.message : '文本分页读取失败');
        onReadFailure?.();
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <DocumentText
        key={`${page.offset ?? 1}/${source ? 'source' : 'preview'}`}
        text={page.text}
        fileName={fileName}
        mediaType={page.mediaType}
        source={source}
        toolResult={toolResult}
        active={active}
        pagination={
          (pageUrl || readPage) && (history.length || page.eof === false)
            ? {
                firstPage,
                fromEnd,
                busy,
                previous: history.length
                  ? () => void load('previous')
                  : undefined,
                next:
                  page.eof === false && page.lines
                    ? (pages) => void load('next', pages)
                    : undefined,
              }
            : undefined
        }
      />
      {error && <StatusNotice tone="danger">{error}</StatusNotice>}
    </>
  );
}
