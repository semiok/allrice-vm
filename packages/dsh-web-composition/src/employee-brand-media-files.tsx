import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  IconDownloadOutlineRegular,
  Modal,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { BrandMediaArticle } from '@allrice/contracts';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import type { ArtifactPreview } from '../../../apps/web/lib/chatflow/workbench-model';
import { NativeDocumentPreview } from '../../../apps/web/app/chatflow/native-document-preview';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import type { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import css from './employee-brand-media.module.css';

export type BrandMediaClient = ReturnType<
  typeof createEmployeeBrandMediaClient
>;
type Asset = { label: string } & (
  { objectId: string; checksum: string } | { revisionId: string }
);

export function BrandMediaReadError({
  message,
  retry,
}: {
  message: string;
  retry?: () => void;
}) {
  return (
    <div role="alert" className={css.error}>
      <span>{message}</span>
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
  const [body, setBody] = useState<{ objectId: string; text: string }>();
  useEffect(() => {
    if (!objectId || !checksum) return;
    const abort = new AbortController();
    void client
      .fileInfo({ objectId, checksum })
      .then(() => client.previewFile(objectId, undefined, abort.signal))
      .then((preview) => {
        if (!abort.signal.aborted && preview.kind === 'text')
          setBody({ objectId, text: preview.text });
      })
      .catch(() => {
        // The exact authorized preview remains available as a file action.
      });
    return () => abort.abort();
  }, [client, objectId, checksum]);
  return body?.objectId === objectId ? body?.text : undefined;
}

export function BrandMediaFiles({
  article,
  panel,
  client,
}: {
  article: BrandMediaArticle;
  panel: EmployeePluginPanel;
  client: BrandMediaClient;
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
        },
      ),
    [scope, signal],
  );
  const files: Asset[] = [
    ...(article.body ? [{ ...article.body, label: '稿件正文' }] : []),
    ...article.references.map((ref) =>
      ref.origin === 'reference'
        ? { revisionId: ref.revisionId, label: '企业资料' }
        : { ...ref.file, label: '参考资料' },
    ),
    ...article.images.map(({ file }) => ({ ...file, label: '配图' })),
  ];
  return files.map((file) => (
    <BrandMediaFileRow
      key={file.label + ('objectId' in file ? file.objectId : file.revisionId)}
      file={file}
      scope={scope}
      client={client}
      source={source}
      signal={signal}
    />
  ));
}

function BrandMediaFileRow({
  file,
  client,
  source,
  scope,
  signal,
}: {
  file: Asset;
  client: BrandMediaClient;
  source: ReturnType<typeof createEmployeePanelsHttpClient>;
  scope: EmployeePluginPanel['scope'];
  signal: AbortSignal;
}) {
  const objectId = 'objectId' in file ? file.objectId : undefined;
  const checksum = 'checksum' in file ? file.checksum : undefined;
  const [name, setName] = useState(file.label);
  const [preview, setPreview] = useState<ArtifactPreview>();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!objectId || !checksum) return;
    let active = true;
    void client
      .fileInfo({ objectId, checksum })
      .then((meta) => {
        if (active) setName(meta.fileName);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, objectId, checksum]);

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
    return client.previewFile(file.objectId, page, readSignal);
  }

  async function perform(action: 'preview' | 'download') {
    setError('');
    setPending(true);
    try {
      if (action === 'preview') {
        setPreview(await readFile());
        setOpen(true);
        return;
      }
      let blob: Blob;
      if ('objectId' in file) {
        await client.fileInfo(file);
        blob = await client.downloadFile(file.objectId);
      } else {
        blob = await source.downloadMaterial(
          { workspaceId: scope.workspaceId, revisionId: file.revisionId },
          signal,
        );
      }
      signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (!signal.aborted)
        setError(error instanceof Error ? error.message : '无法读取这份文件。');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <>
      <div className={css['file-row']}>
        <span>{name}</span>
        <span className={css.actions}>
          {pending && <TextShimmer active>正在读取…</TextShimmer>}
          <Button
            size="sm"
            disabled={pending}
            onClick={() => void perform('preview')}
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
        <Modal
          open
          title="稿件预览"
          closeLabel="关闭稿件预览"
          onClose={() => setOpen(false)}
          footer={
            <Button data-modal-autofocus onClick={() => setOpen(false)}>
              关闭
            </Button>
          }
        >
          <div className={css.preview}>
            <NativeDocumentPreview
              preview={preview}
              fileName={name}
              readPage={readFile}
            />
          </div>
        </Modal>
      )}
    </>
  );
}
