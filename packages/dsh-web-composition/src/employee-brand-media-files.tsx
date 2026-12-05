import { StatusNotice } from '@allrice/ui/workbench';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconDownloadOutlineRegular,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { BrandMediaArticle } from '@allrice/contracts';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import type { ArtifactPreview } from '../../../apps/web/lib/chatflow/workbench-model';
import { NativeDocumentPreview } from '../../../apps/web/app/chatflow/native-document-preview';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import type { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import {
  BrandMediaButton as Button,
  BrandMediaDialog,
} from './employee-brand-media-controls';
import css from './employee-brand-media.module.css';

export type BrandMediaClient = ReturnType<
  typeof createEmployeeBrandMediaClient
>;

export function saveBrandMediaFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function BrandMediaPdfPreview({
  base64,
  name,
}: {
  base64: string;
  name: string;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const bytes = Uint8Array.from(atob(base64), (character) =>
      character.charCodeAt(0),
    );
    const objectUrl = URL.createObjectURL(
      new Blob([bytes], { type: 'application/pdf' }),
    );
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [base64]);
  return url ? (
    <iframe
      className={css['pdf-preview']}
      title={name}
      src={url}
      referrerPolicy="no-referrer"
    />
  ) : (
    <TextShimmer>正在读取 PDF…</TextShimmer>
  );
}
type FilePin = { objectId: string; checksum: string };
type Asset = { label: string } & (
  FilePin | { revisionId: string; sourceId: string }
);

export function useBrandMediaFileAccess(signal: AbortSignal) {
  const [epochs, setEpochs] = useState<Record<string, number>>({});
  const observed = useRef(epochs);
  const key = ({ objectId, checksum }: FilePin) => objectId + ':' + checksum;
  return {
    epoch(file: FilePin) {
      return epochs[key(file)] ?? 0;
    },
    verify(file: FilePin, epoch: number) {
      signal.throwIfAborted();
      if ((observed.current[key(file)] ?? 0) !== epoch)
        throw Error('这份文件的读取已失效，请重试。');
    },
    retire(file: FilePin, expected: number) {
      if (signal.aborted) return;
      const id = key(file);
      if ((observed.current[id] ?? 0) !== expected) return;
      observed.current = { ...observed.current, [id]: expected + 1 };
      setEpochs(observed.current);
    },
  };
}

export function BrandMediaReadError({
  message,
  retry,
}: {
  message: string;
  retry?: () => void;
}) {
  return (
    <div className={css.error}>
      <StatusNotice tone="danger">{message}</StatusNotice>
      {retry && (
        <Button size="sm" variant="outline" onClick={retry}>
          重试
        </Button>
      )}
    </div>
  );
}

export function useBrandMediaAsset(
  client: BrandMediaClient,
  file: BrandMediaArticle['body'],
) {
  const objectId = file?.objectId;
  const checksum = file?.checksum;
  const key = file
    ? `${file.objectId}:${file.versionId}:${file.checksum}`
    : null;
  const [body, setBody] = useState<{ key: string; text: string }>();
  useEffect(() => {
    if (!key || !objectId || !checksum) return;
    const abort = new AbortController();
    void client
      .fileInfo({ objectId, checksum })
      .then(() => client.previewFile(objectId, undefined, abort.signal))
      .then((preview) => {
        if (!abort.signal.aborted && preview.kind === 'text')
          setBody({ key, text: preview.text });
      })
      .catch(() => {
        // The exact authorized preview remains available as a file action.
      });
    return () => abort.abort();
  }, [client, key, objectId, checksum]);
  return body?.key === key ? body?.text : undefined;
}

export function BrandMediaFiles({
  article,
  panel,
  client,
  access,
}: {
  article: BrandMediaArticle;
  panel: EmployeePluginPanel;
  client: BrandMediaClient;
  access: ReturnType<typeof useBrandMediaFileAccess>;
}) {
  const { scope, signal } = panel;
  const source = useMemo(
    () =>
      createEmployeePanelsHttpClient(
        {
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
          threadId: scope.threadId,
        },
        {
          expectedViewerId: scope.personId,
          lifetimeSignal: signal,
          fetch(input, init) {
            const headers = new Headers(init?.headers);
            headers.set('x-allrice-organization-id', scope.organizationId);
            headers.set('x-allrice-workspace-id', scope.workspaceId);
            return fetch(input, { ...init, headers });
          },
        },
      ),
    [scope, signal],
  );
  const files: Asset[] = [
    ...(article.body ? [{ ...article.body, label: '稿件正文' }] : []),
    ...article.references.map((ref) =>
      ref.origin === 'reference'
        ? {
            revisionId: ref.revisionId,
            sourceId: ref.sourceId,
            label: '企业资料',
          }
        : { ...ref.file, label: '参考资料' },
    ),
  ];
  const row = (file: Asset) => (
    <BrandMediaFileRow
      key={
        file.label +
        ('objectId' in file
          ? file.objectId + ':' + file.checksum
          : file.revisionId)
      }
      file={file}
      scope={scope}
      client={client}
      source={source}
      signal={signal}
      epoch={'objectId' in file ? access.epoch(file) : 0}
      access={access}
    />
  );
  return (
    <>
      {article.images.length > 0 && (
        <div className={css['image-grid']}>
          {article.images.map(({ file }, index) => {
            const label = index === 0 ? '封面图' : '配图 ' + index;
            return (
              <div
                key={file.objectId + ':' + file.checksum}
                className={css['image-card']}
              >
                {access.epoch(file) ? (
                  <div className={css['image-preview']}>
                    <small>{label}</small>
                  </div>
                ) : (
                  <BrandMediaThumbnail
                    client={client}
                    file={file}
                    label={label}
                  />
                )}
                {row({ ...file, label: '配图' })}
              </div>
            );
          })}
        </div>
      )}
      {files.map(row)}
    </>
  );
}

function BrandMediaThumbnail({
  client,
  file,
  label,
}: {
  client: BrandMediaClient;
  file: BrandMediaArticle['images'][number]['file'];
  label: string;
}) {
  const { objectId, checksum } = file;
  const [preview, setPreview] =
    useState<Extract<ArtifactPreview, { kind: 'image' }>>();
  useEffect(() => {
    const active = new AbortController();
    void client
      .fileInfo({ objectId, checksum })
      .then(() => client.previewFile(objectId, undefined, active.signal))
      .then((value) => {
        if (
          !active.signal.aborted &&
          value.kind === 'image' &&
          ['image/png', 'image/jpeg', 'image/webp'].includes(value.mediaType)
        )
          setPreview(value);
      })
      .catch(() => undefined);
    return () => active.abort();
  }, [client, objectId, checksum]);
  return (
    <div className={css['image-preview']}>
      {preview ? (
        <img
          src={`data:${preview.mediaType};base64,${preview.base64}`}
          alt={label}
        />
      ) : (
        <small>{label}</small>
      )}
    </div>
  );
}

function BrandMediaFileRow({
  file,
  client,
  source,
  scope,
  signal,
  epoch,
  access,
}: {
  file: Asset;
  client: BrandMediaClient;
  source: ReturnType<typeof createEmployeePanelsHttpClient>;
  scope: EmployeePluginPanel['scope'];
  signal: AbortSignal;
  epoch: number;
  access: ReturnType<typeof useBrandMediaFileAccess>;
}) {
  const objectId = 'objectId' in file ? file.objectId : undefined;
  const checksum = 'checksum' in file ? file.checksum : undefined;
  const revisionId = 'revisionId' in file ? file.revisionId : undefined;
  const sourceId = 'sourceId' in file ? file.sourceId : undefined;
  const [name, setName] = useState(file.label);
  const [record, setRecord] = useState<{
    epoch: number;
    preview: ArtifactPreview;
  }>();
  const preview = record?.epoch === epoch ? record.preview : undefined;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const readName = useCallback(
    () =>
      objectId && checksum
        ? client.fileInfo({ objectId, checksum }).then((meta) => meta.fileName)
        : revisionId && sourceId
          ? source
              .selectMaterial(
                { workspaceId: scope.workspaceId, revisionId },
                signal,
              )
              .then((meta) =>
                meta.viewerId === scope.personId &&
                meta.workspaceId === scope.workspaceId &&
                meta.selection.revisionId === revisionId &&
                meta.selection.sourceId === sourceId
                  ? meta.selection.fileName
                  : null,
              )
          : Promise.resolve(null),
    [client, objectId, checksum, revisionId, sourceId, source, scope, signal],
  );
  useEffect(() => {
    let active = true;
    void readName()
      .then((fileName) => {
        if (active && fileName) setName(fileName);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [readName]);

  async function readFile(
    page?: { source?: boolean; offset?: number },
    readSignal = signal,
  ) {
    if ('revisionId' in file)
      return source.previewMaterial(
        {
          workspaceId: scope.workspaceId,
          revisionId: file.revisionId,
          ...page,
        },
        readSignal,
      );
    await client.fileInfo(file);
    const value = await client.previewFile(file.objectId, page, readSignal);
    access.verify(file, epoch);
    return value;
  }

  async function perform(action: 'preview' | 'download') {
    setError('');
    setPending(true);
    try {
      const fileName = await readName();
      if (!fileName) throw Error('无法读取这份文件。');
      if (action === 'preview') {
        const extension = fileName.split('.').at(-1)?.toLowerCase();
        const value =
          extension && ['xlsx', 'xls', 'csv', 'tsv'].includes(extension)
            ? { kind: 'download_only' as const, reason: '请下载查看表格原件。' }
            : await readFile();
        if ('objectId' in file) access.verify(file, epoch);
        else signal.throwIfAborted();
        setRecord({ epoch, preview: value });
        setOpen(true);
        return;
      }
      let blob: Blob;
      if ('objectId' in file) {
        blob = await client.downloadFile(file.objectId);
      } else {
        blob = await source.downloadMaterial(
          { workspaceId: scope.workspaceId, revisionId: file.revisionId },
          signal,
        );
      }
      if ('objectId' in file) access.verify(file, epoch);
      else signal.throwIfAborted();
      saveBrandMediaFile(blob, fileName);
    } catch (error) {
      if (!signal.aborted) {
        if ('objectId' in file) access.retire(file, epoch);
        setOpen(false);
        setRecord(undefined);
        setError(error instanceof Error ? error.message : '无法读取这份文件。');
      }
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <>
      <div className={css['file-row']}>
        <span>{name}</span>
        <span className={css.actions}>
          <span
            className={css['file-status']}
            data-pending={pending}
            role={pending ? 'status' : undefined}
          >
            <TextShimmer active={pending}>正在读取…</TextShimmer>
          </span>
          <Button
            size="sm"
            disabled={pending}
            aria-label={`预览 ${name}`}
            onClick={(event) => {
              previewTrigger.current = event.currentTarget;
              void perform('preview');
            }}
          >
            预览
          </Button>
          <Button
            size="sm"
            disabled={pending}
            aria-label={`下载 ${name}`}
            icon={<IconDownloadOutlineRegular size={16} />}
            onClick={() => void perform('download')}
          >
            下载
          </Button>
        </span>
      </div>
      {error && <BrandMediaReadError message={error} />}
      {open && preview && (
        <BrandMediaDialog
          size="wide"
          returnFocus={previewTrigger.current}
          title="稿件预览"
          closeLabel="关闭稿件预览"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                icon={<IconDownloadOutlineRegular size={16} />}
                onClick={() => void perform('download')}
              >
                下载原件
              </Button>
              <Button data-modal-autofocus onClick={() => setOpen(false)}>
                关闭
              </Button>
            </>
          }
        >
          <div className={css.preview}>
            {preview.kind === 'pdf' ? (
              <BrandMediaPdfPreview base64={preview.base64} name={name} />
            ) : preview.kind === 'spreadsheet' ? (
              <p>请下载查看表格原件。</p>
            ) : (
              <NativeDocumentPreview
                preview={preview}
                fileName={name}
                readPage={readFile}
                onReadFailure={() => {
                  if ('objectId' in file) access.retire(file, epoch);
                  setRecord(undefined);
                  setOpen(false);
                  if (!signal.aborted)
                    setError('无法继续读取这份文件，请重新核对资料权限。');
                }}
              />
            )}
          </div>
        </BrandMediaDialog>
      )}
    </>
  );
}
