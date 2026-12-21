import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  delegatedArtifactPreviewPath,
  type DelegatedArtifactReference,
  type DEntryDelegationStatus,
  UuidSchema,
} from '@allrice/contracts';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { fileToBase64 } from '../../../apps/web/app/chatflow/chatflow-utils';
import { NativeDocumentPreview } from '../../../apps/web/app/chatflow/native-document-preview';
import { DocumentPreviewLoading } from '../../../apps/web/app/chatflow/document-preview-controls';
import { StatusNotice } from '../../../apps/web/app/chatflow/workbench-panel-alert';
import type { ArtifactPreview } from '../../../apps/web/lib/chatflow/workbench-model';
import { EmployeePanelSurface } from './employee-panel-surface';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
} from './employee-account-workbench';
import { sessionHistoryDenied } from './employee-sidebar-history';

const subscribeNothing = () => () => {};

export type DelegationArtifactReader = ((
  id: string,
  signal: AbortSignal,
) => Promise<DEntryDelegationStatus>) & {
  subscribe?: (listener: () => void) => () => void;
  getSnapshot?: (id: string) => AbortSignal;
  getArtifactsSnapshot?: (
    taskId: string,
  ) => ReadonlyMap<string, { readonly signal: AbortSignal }> | undefined;
  withdrawArtifact?(taskId: string, referenceId: string): void;
};

const artifactTab = 'allrice-delegated-artifact';
const artifactResource = 'dsh-resource://' + artifactTab + '/';
const artifactTitle = '交付物预览';
export const artifactReviewMs = 1500;

export function artifactAddress(taskId: string, referenceId: string) {
  return artifactResource + taskId + '/' + referenceId;
}

function readArtifactAddress(address: string) {
  if (!address.startsWith(artifactResource)) return;
  const [task, reference, ...remaining] = address
    .slice(artifactResource.length)
    .split('/');
  const taskId = UuidSchema.safeParse(task);
  const referenceId = UuidSchema.safeParse(reference);
  if (remaining.length || !taskId.success || !referenceId.success) return;
  return { taskId: taskId.data, referenceId: referenceId.data };
}

type ArtifactStatus = {
  owner: EmployeeAccountActiveRoot;
  references: readonly DelegatedArtifactReference[];
};

type ArtifactPreviewState =
  | { kind: 'document'; fileName: string; view: ArtifactPreview }
  | { kind: 'unsupported' | 'denied' | 'temporary' };

async function delegatedDocumentPreview(
  reference: DelegatedArtifactReference,
  bytes: Uint8Array,
): Promise<ArtifactPreview> {
  const { format, fileName } = reference;
  if (format === 'text' || format === 'markdown' || format === 'json')
    return {
      kind: 'text',
      mediaType: 'text/plain',
      eof: true,
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    };

  const base64 = await fileToBase64(
    new File([new Uint8Array(bytes)], fileName),
  );
  if (format === 'xlsx') return { kind: 'spreadsheet', format, base64 };
  if (format === 'html') return { kind: 'html', base64 };
  if (format === 'png' || format === 'jpeg' || format === 'webp')
    return { kind: 'image', mediaType: `image/${format}`, base64 };
  return { kind: 'pdf', base64, converted: format !== 'pdf' };
}

export function bindEmployeeDelegatedArtifactPreview(
  ctx: Context,
  read: DelegationArtifactReader,
  selection: EmployeeAccountSelection,
  lifetime: AbortSignal,
  isDenied: (status: DEntryDelegationStatus) => boolean,
) {
  const artifactWithdrawals = new EventTarget();
  const artifactStatuses = new EventTarget();
  const previewTitles = new WeakMap<
    EmployeeAccountActiveRoot,
    Map<string, string>
  >();
  const titleChanges = new EventTarget();

  function setPreviewTitle(
    owner: EmployeeAccountActiveRoot,
    address: string,
    fileName?: string,
  ) {
    let titles = previewTitles.get(owner);
    if (!titles && fileName) {
      titles = new Map();
      previewTitles.set(owner, titles);
    }
    if (!titles || titles.get(address) === fileName) return;
    if (fileName) titles.set(address, fileName);
    else titles.delete(address);
    titleChanges.dispatchEvent(new Event(address));
  }

  function ArtifactPreviewTitle({
    sessionId,
    useTabInfo,
  }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
    const { tab } = useTabInfo();
    const { contentId } = tab;
    const owner = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
      () => null,
    );
    const fileName = useSyncExternalStore(
      (listener) => {
        titleChanges.addEventListener(contentId, listener);
        return () => titleChanges.removeEventListener(contentId, listener);
      },
      () =>
        owner &&
        !owner.signal.aborted &&
        !owner.root.signal.aborted &&
        owner.root.target.nativeSessionId === sessionId
          ? previewTitles.get(owner)?.get(contentId)
          : undefined,
    );
    return fileName ?? artifactTitle;
  }

  function ArtifactPreviewTab({
    sessionId,
    useTabInfo,
    previewContext,
  }: PropsRuntime<'sidebar.right.pane.tab'> & { previewContext: Context }) {
    const { tab } = useTabInfo();
    const address = tab.contentId;
    const taskId = readArtifactAddress(address)?.taskId;
    const owner = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
      () => null,
    );
    const grant = useSyncExternalStore(
      read.subscribe ?? subscribeNothing,
      () => (taskId ? read.getSnapshot?.(taskId) : undefined),
    );
    const [retry, setRetry] = useState(0);
    const [loaded, setLoaded] = useState<{
      address: string;
      owner: EmployeeAccountActiveRoot;
      grant: AbortSignal | undefined;
      visit: number;
      content: ArtifactPreviewState;
    }>();
    const visit = tab.navigation.revision;
    const visible = tab.visible;
    useEffect(() => {
      const issued = readArtifactAddress(address);
      if (
        !issued ||
        !owner ||
        !visible ||
        owner.root.target.nativeSessionId !== sessionId
      )
        return;
      const { referenceId, taskId } = issued;
      const stop = new AbortController();
      const active = AbortSignal.any([
        stop.signal,
        lifetime,
        owner.signal,
        owner.root.signal,
        tab.signal,
        ...(grant ? [grant] : []),
      ]);
      if (active.aborted) return;
      const key = { address, owner, grant, visit };
      const operation = new AbortController();
      const signal = AbortSignal.any([active, operation.signal]);
      const isCurrent = () =>
        !signal.aborted && selection.getSnapshot() === owner;
      let timer: number | undefined;
      let reference: DelegatedArtifactReference | undefined;
      let fileGrant: AbortSignal | undefined;
      const clear = () => {
        window.clearTimeout(timer);
        setPreviewTitle(owner, address);
        setLoaded((current) =>
          current?.owner === owner && current.address === address
            ? undefined
            : current,
        );
      };
      function fail(kind: 'denied' | 'temporary') {
        if (!isCurrent()) return;
        operation.abort();
        clear();
        setLoaded({ ...key, content: { kind } });
        if (kind === 'denied')
          artifactWithdrawals.dispatchEvent(
            new CustomEvent(taskId, { detail: { owner } }),
          );
      }
      const withdraw = () => fail('denied');
      const failRead = (error: unknown) => {
        if (!isCurrent()) return;
        if (!sessionHistoryDenied(error)) return fail('temporary');
        withdraw();
        read.withdrawArtifact?.(taskId, referenceId);
      };
      const observeStatus = (event: Event) => {
        const { owner: source, references } = (
          event as CustomEvent<ArtifactStatus>
        ).detail;
        if (
          reference &&
          source === owner &&
          !references.some(({ id }) => id === referenceId)
        )
          fail('denied');
      };
      async function readBytes(file: DelegatedArtifactReference) {
        const path = delegatedArtifactPreviewPath(file);
        const reply = await previewContext.remote.workspaceFiles.readBytes(
          sessionId,
          path,
          {},
          signal,
        );
        if (!reply.ok) throw reply.error;
        if (
          reply.value.version !== file.id ||
          reply.value.absolutePath !== path ||
          !reply.value.eof
        )
          throw Error('Delegated preview changed');
        const view = await delegatedDocumentPreview(file, reply.value.data);
        if (isCurrent())
          setLoaded({
            ...key,
            content: { kind: 'document', view, fileName: file.fileName },
          });
      }
      async function refresh() {
        try {
          const status = await read(taskId, signal);
          if (!isCurrent()) return;
          const file = status.delegatedArtifacts?.find(
            ({ id }) => id === referenceId,
          );
          if (
            status.id !== taskId ||
            status.state !== 'succeeded' ||
            isDenied(status) ||
            !file
          )
            return fail('denied');

          if (!reference) {
            const grants = read.getArtifactsSnapshot?.(taskId);
            fileGrant = grants?.get(referenceId)?.signal;
            if (grants && (!fileGrant || fileGrant.aborted)) return withdraw();
            fileGrant?.addEventListener('abort', withdraw, { once: true });
            reference = file;
            setPreviewTitle(key.owner, address, file.fileName);
            if (file.format === 'zip')
              setLoaded({ ...key, content: { kind: 'unsupported' } });
            else void readBytes(file).catch(failRead);
          }
          timer = window.setTimeout(refresh, artifactReviewMs);
        } catch (error) {
          failRead(error);
        }
      }

      active.addEventListener('abort', clear, { once: true });
      artifactStatuses.addEventListener(taskId, observeStatus);
      void refresh();
      return () => {
        artifactStatuses.removeEventListener(taskId, observeStatus);
        fileGrant?.removeEventListener('abort', withdraw);
        active.removeEventListener('abort', clear);
        stop.abort();
        clear();
      };
    }, [
      address,
      grant,
      owner,
      previewContext,
      retry,
      sessionId,
      tab.signal,
      visible,
      visit,
    ]);

    if (
      !visible ||
      !owner ||
      lifetime.aborted ||
      owner.signal.aborted ||
      owner.root.signal.aborted ||
      tab.signal.aborted ||
      grant?.aborted ||
      owner.root.target.nativeSessionId !== sessionId
    )
      return null;
    const content =
      loaded?.address === address &&
      loaded.owner === owner &&
      loaded.grant === grant &&
      loaded.visit === visit
        ? loaded.content
        : undefined;
    return (
      <EmployeePanelSurface part="body">
        {content?.kind === 'unsupported' ? (
          <StatusNotice>此文件不支持预览。</StatusNotice>
        ) : content?.kind === 'document' ? (
          <NativeDocumentPreview
            preview={content.view}
            fileName={content.fileName}
          />
        ) : content ? (
          <StatusNotice tone="danger">
            {content.kind === 'denied'
              ? '此交付物已无法查看。'
              : '暂时无法预览交付物。'}
            {content.kind === 'temporary' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setLoaded(undefined);
                  setRetry((value) => value + 1);
                }}
              >
                重试
              </Button>
            )}
          </StatusNotice>
        ) : (
          <DocumentPreviewLoading label="正在读取交付物…" />
        )}
      </EmployeePanelSurface>
    );
  }

  ctx.inject(
    ['sidebarRightTabs', 'sidebarRight', 'remote.workspaceFiles'],
    (scope) => {
      scope.effect(() =>
        scope.sidebarRightTabs.register({
          id: artifactTab,
          kind: artifactTab,
          patterns: [artifactResource + '[\\s\\S]+'],
          priority: 'extension',
          canOpen: (address) => Boolean(readArtifactAddress(address)),
          title: () => artifactTitle,
        }),
      );
      scope.slots.inject('sidebar.right.pane.tab.title', () =>
        scope.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: artifactTab },
          ArtifactPreviewTitle,
        ),
      );
      scope.slots.inject('sidebar.right.pane.tab', () =>
        scope.slots.register(
          { name: 'sidebar.right.pane.tab', key: artifactTab },
          (props: PropsRuntime<'sidebar.right.pane.tab'>) => (
            <ArtifactPreviewTab {...props} previewContext={scope} />
          ),
        ),
      );
    },
  );

  return {
    publishStatus(
      taskId: string,
      owner: EmployeeAccountActiveRoot,
      references: readonly DelegatedArtifactReference[],
    ) {
      artifactStatuses.dispatchEvent(
        new CustomEvent<ArtifactStatus>(taskId, {
          detail: { owner, references },
        }),
      );
    },
    onWithdrawal(
      taskId: string,
      listener: (owner: EmployeeAccountActiveRoot) => void,
    ) {
      const observe = (event: Event) =>
        listener(
          (event as CustomEvent<{ owner: EmployeeAccountActiveRoot }>).detail
            .owner,
        );
      artifactWithdrawals.addEventListener(taskId, observe);
      return () => artifactWithdrawals.removeEventListener(taskId, observe);
    },
  };
}
