import { StatusNotice } from '@allrice/ui/workbench';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconDownloadOutlineRegular,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { BrandMediaArticle } from '@allrice/contracts';
import {
  createEmployeePanelsHttpClient,
  EmployeePanelsHttpError,
} from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import { ReferenceSelectionUnavailableError } from '../../../apps/web/lib/chatflow/reference-selection';
import type { ArtifactPreview } from '../../../apps/web/lib/chatflow/workbench-model';
import { NativeDocumentPreview } from '../../../apps/web/app/chatflow/native-document-preview';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import {
  EmployeeBrandMediaRequestError,
  type createEmployeeBrandMediaClient,
} from './employee-brand-media-client';
import { EmployeePluginUnavailableError } from './employee-plugin-carrier-authority';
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
type AssetPin = FilePin | { revisionId: string; sourceId: string };
type Asset = { label: string } & AssetPin;
const emptyAccess = { epoch: 0, denied: false };
const pinKey = (file: AssetPin) =>
  'objectId' in file
    ? file.objectId + ':' + file.checksum
    : file.sourceId + ':' + file.revisionId;

export function brandMediaSourceDenied(error: unknown) {
  return (
    error instanceof ReferenceSelectionUnavailableError ||
    ((error instanceof EmployeePanelsHttpError ||
      error instanceof EmployeeBrandMediaRequestError) &&
      [403, 404, 409, 410].includes(error.status))
  );
}

export function useBrandMediaFileAccess(
  signal: AbortSignal,
  unavailable: () => void,
) {
  const [pins, setPins] = useState<Record<string, typeof emptyAccess>>({});
  const current = useRef(pins);
  const verify = useCallback(
    (file: AssetPin, epoch: number) => {
      signal.throwIfAborted();
      if ((current.current[pinKey(file)] ?? emptyAccess).epoch !== epoch)
        throw Error('这份文件的读取已失效，请重试。');
    },
    [signal],
  );
  const read = useCallback(
    async <T,>(
      file: AssetPin,
      epoch: number,
      operation: () => Promise<T>,
      reauthorize = false,
    ) => {
      const key = pinKey(file);
      const isCurrent = () =>
        (current.current[key] ?? emptyAccess).epoch === epoch;
      try {
        verify(file, epoch);
        const value = await operation();
        verify(file, epoch);
        if (reauthorize && current.current[key]?.denied) {
          current.current = {
            ...current.current,
            [key]: { epoch, denied: false },
          };
          setPins(current.current);
        }
        return value;
      } catch (error) {
        if (!signal.aborted) {
          if (
            error instanceof EmployeePluginUnavailableError ||
            (error instanceof EmployeePanelsHttpError && error.status === 401)
          )
            unavailable();
          else if (isCurrent() && brandMediaSourceDenied(error)) {
            current.current = {
              ...current.current,
              [key]: { epoch: epoch + 1, denied: true },
            };
            setPins(current.current);
          }
        }
        throw error;
      }
    },
    [signal, unavailable, verify],
  );
  return {
    read,
    verify,
    snapshot: (file: AssetPin) => pins[pinKey(file)] ?? emptyAccess,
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
  file: FilePin | null,
  access: ReturnType<typeof useBrandMediaFileAccess>,
) {
  const objectId = file?.objectId;
  const checksum = file?.checksum;
  const { denied, epoch } = file ? access.snapshot(file) : emptyAccess;
  const key = file ? pinKey(file) + ':' + epoch : null;
  const { read } = access;
  const [record, setRecord] = useState<{
    key: string;
    preview: ArtifactPreview;
  }>();
  useEffect(() => {
    if (!key || !objectId || !checksum || denied) return;
    const abort = new AbortController();
    void read({ objectId, checksum }, epoch, async () => {
      await client.fileInfo({ objectId, checksum }, abort.signal);
      return client.previewFile(objectId, undefined, abort.signal);
    })
      .then((preview) => {
        if (!abort.signal.aborted) setRecord({ key, preview });
      })
      .catch(() => {
        // The exact authorized preview remains available as a file action.
      });
    return () => abort.abort();
  }, [client, key, objectId, checksum, denied, epoch, read]);
  return !denied && record?.key === key ? record?.preview : undefined;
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
                <BrandMediaThumbnail
                  client={client}
                  file={file}
                  label={label}
                  access={access}
                />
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
  access,
}: {
  client: BrandMediaClient;
  file: BrandMediaArticle['images'][number]['file'];
  label: string;
  access: ReturnType<typeof useBrandMediaFileAccess>;
}) {
  const preview = useBrandMediaAsset(client, file, access);
  return (
    <div className={css['image-preview']}>
      {preview?.kind === 'image' &&
      ['image/png', 'image/jpeg', 'image/webp'].includes(preview.mediaType) ? (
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
  access,
}: {
  file: Asset;
  client: BrandMediaClient;
  source: ReturnType<typeof createEmployeePanelsHttpClient>;
  scope: EmployeePluginPanel['scope'];
  signal: AbortSignal;
  access: ReturnType<typeof useBrandMediaFileAccess>;
}) {
  const objectId = 'objectId' in file ? file.objectId : undefined;
  const checksum = 'checksum' in file ? file.checksum : undefined;
  const revisionId = 'revisionId' in file ? file.revisionId : undefined;
  const sourceId = 'sourceId' in file ? file.sourceId : undefined;
  const { denied, epoch } = access.snapshot(file);
  const { read } = access;
  const [nameRecord, setName] = useState<{ epoch: number; name: string }>();
  const name =
    !denied && nameRecord?.epoch === epoch ? nameRecord.name : file.label;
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
    async (active: AbortSignal) => {
      if (objectId && checksum)
        return read(
          { objectId, checksum },
          epoch,
          async () =>
            (await client.fileInfo({ objectId, checksum }, active)).fileName,
        );
      if (!revisionId || !sourceId) throw Error('无法读取这份文件。');
      return read({ revisionId, sourceId }, epoch, async () => {
        const meta = await source.selectMaterial(
          { workspaceId: scope.workspaceId, revisionId },
          active,
        );
        if (
          meta.viewerId !== scope.personId ||
          meta.workspaceId !== scope.workspaceId ||
          meta.selection.revisionId !== revisionId ||
          meta.selection.sourceId !== sourceId
        )
          throw new EmployeePanelsHttpError(403, '无法读取这份文件。');
        return meta.selection.fileName;
      });
    },
    [
      client,
      objectId,
      checksum,
      revisionId,
      sourceId,
      source,
      scope,
      epoch,
      read,
    ],
  );
  useEffect(() => {
    if (denied) return;
    const active = new AbortController();
    void readName(active.signal)
      .then((fileName) => {
        if (!active.signal.aborted) setName({ epoch, name: fileName });
      })
      .catch(() => {});
    return () => active.abort();
  }, [denied, epoch, readName]);

  const readFile = useCallback(
    (page?: { source?: boolean; offset?: number }, readSignal = signal) => {
      if (revisionId && sourceId)
        return read(
          { revisionId, sourceId },
          epoch,
          () =>
            source.previewMaterial(
              { workspaceId: scope.workspaceId, revisionId, ...page },
              readSignal,
            ),
          true,
        );
      if (!objectId || !checksum) throw Error('无法读取这份文件。');
      const pin = { objectId, checksum };
      return read(
        pin,
        epoch,
        async () => {
          await client.fileInfo(pin, readSignal);
          return client.previewFile(objectId, page, readSignal);
        },
        true,
      );
    },
    [
      signal,
      revisionId,
      sourceId,
      read,
      epoch,
      source,
      scope.workspaceId,
      objectId,
      checksum,
      client,
    ],
  );
  const previewFailed = useCallback(() => {
    setRecord(undefined);
    setOpen(false);
    if (!signal.aborted) setError('无法继续读取这份文件，请重新核对资料权限。');
  }, [signal]);

  async function perform(action: 'preview' | 'download') {
    setError('');
    setPending(true);
    try {
      const fileName = await readName(signal);
      if (action === 'preview') {
        const extension = fileName.split('.').at(-1)?.toLowerCase();
        const value =
          extension && ['xlsx', 'xls', 'csv', 'tsv'].includes(extension)
            ? await read(
                file,
                epoch,
                async () => ({
                  kind: 'download_only' as const,
                  reason: '请下载查看表格原件。',
                }),
                true,
              )
            : await readFile();
        signal.throwIfAborted();
        access.verify(file, epoch);
        setName({ epoch, name: fileName });
        setRecord({ epoch, preview: value });
        setOpen(true);
        return;
      }
      const blob = await read(
        file,
        epoch,
        () =>
          'objectId' in file
            ? client.downloadFile(file.objectId)
            : source.downloadMaterial(
                { workspaceId: scope.workspaceId, revisionId: file.revisionId },
                signal,
              ),
        true,
      );
      signal.throwIfAborted();
      access.verify(file, epoch);
      setName({ epoch, name: fileName });
      saveBrandMediaFile(blob, fileName);
    } catch (error) {
      if (!signal.aborted) {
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
                onReadFailure={previewFailed}
              />
            )}
          </div>
        </BrandMediaDialog>
      )}
    </>
  );
}
