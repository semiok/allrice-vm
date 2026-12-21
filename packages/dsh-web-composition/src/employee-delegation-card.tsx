import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  Button,
  DisclosureRow,
  IconChevronDownOutlineRegular,
  StateDot,
  Tag,
  TextShimmer,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { Button as WorkbenchButton } from '@allrice/ui/workbench';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import {
  DEntryDelegationToolName,
  delegatedArtifactPreviewPath,
  type DelegatedArtifactReference,
  UuidSchema,
  type DEntryDelegationStatus,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AssistantMarkdown } from '../../../apps/web/app/chatflow/assistant-markdown';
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
import { EmployeeDelegationReadOnly } from './employee-delegation-sidebar';
import { sessionHistoryDenied } from './employee-sidebar-history';
import css from './employee-delegation-card.module.css';

const labels = {
  queued: ['已受理，排队中', 'idle'],
  reserved: ['正在准备', 'ongoing'],
  dispatching: ['正在交给同事', 'ongoing'],
  running: ['同事处理中', 'ongoing'],
  recovering: ['正在恢复', 'ongoing'],
  uncertain: ['结果待核对', 'warning'],
  succeeded: ['已完成', 'done'],
  failed: ['未完成', 'error'],
  cancelled: ['已取消', 'idle'],
} satisfies Record<DEntryDelegationStatus['state'], [string, StateDotState]>;
const definiteRefusals = new Set([
  'Error: tool call aborted before dispatch',
  'Error: D_ENTRY_DELEGATION_AUTHORITY_DENIED',
  'Error: D_ENTRY_DELEGATION_INVALID_ARGUMENTS',
  'Error: D_ENTRY_DELEGATION_SOURCE_DENIED',
  'Error: D_ENTRY_DELEGATION_ORIGIN_DENIED',
]);
const terminal = new Set(['succeeded', 'failed', 'cancelled']);
const subscribeNothing = () => () => {};

export type DelegationReader = ((
  id: string,
  signal: AbortSignal,
) => Promise<DEntryDelegationStatus>) & {
  subscribe?: (listener: () => void) => () => void;
  getSnapshot?: (id: string) => AbortSignal;
  getArtifactsSnapshot?: (
    taskId: string,
  ) => ReadonlyMap<string, { readonly signal: AbortSignal }> | undefined;
  withdrawArtifact?(taskId: string, referenceId: string): void;
  holdTarget?(
    target: DEntryDelegationStatus,
    signal: AbortSignal,
  ): AbortSignal | undefined;
  isTargetUncovered?(target: DEntryDelegationStatus): boolean;
  canCoverTarget?(target: DEntrySelectionInput): boolean;
  coverTarget?(
    target: DEntrySelectionInput,
    signal: AbortSignal,
  ): Promise<void>;
};

const artifactTab = 'allrice-delegated-artifact';
const artifactResource = 'dsh-resource://' + artifactTab + '/';
const artifactTitle = '交付物预览';
const artifactReviewMs = 1500;

function artifactAddress(taskId: string, referenceId: string) {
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

type ConversationNotice = 'workspace' | 'unavailable';
type Disclosure = ReturnType<ToolCallViewProps['useDisclosure']>;

function ReceiptStatus({ label }: { label: string }) {
  return (
    <Tag className={css.status}>
      <TextShimmer>{label}</TextShimmer>
    </Tag>
  );
}

export function DelegationTaskActions({
  className,
  toggleClassName,
  expanded,
  toggle,
  open,
  disabled,
  stop,
}: {
  className?: string;
  toggleClassName?: string;
  expanded: boolean;
  toggle?: () => void;
  open(): void;
  disabled: boolean;
  stop?: { pending: boolean; run(): void };
}) {
  return (
    <div className={className}>
      {stop && (
        <WorkbenchButton
          className={css.cancelTask}
          variant="outline"
          size="sm"
          disabled={stop.pending}
          onClick={stop.run}
        >
          {stop.pending ? '正在取消…' : '取消任务'}
        </WorkbenchButton>
      )}
      {toggle && (
        <WorkbenchButton
          variant="ghost"
          size="sm"
          className={toggleClassName}
          aria-expanded={expanded}
          onClick={toggle}
          endIcon={<IconChevronDownOutlineRegular size={12} />}
        >
          {expanded ? '收起' : '展开'}
        </WorkbenchButton>
      )}
      <WorkbenchButton
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={open}
      >
        查看会话
      </WorkbenchButton>
    </div>
  );
}

export function bindEmployeeDelegationCard(
  ctx: Context,
  read: DelegationReader,
  open: (
    target: DEntryDelegationStatus,
    signal: AbortSignal,
    followWorkspace: boolean,
    cover: (signal: AbortSignal) => Promise<void> | undefined,
    authorization: AbortSignal | undefined,
  ) => Promise<ConversationNotice | undefined>,
  lifetime: AbortSignal,
  directory: {
    selection: EmployeeAccountSelection;
    isDenied(target: DEntryDelegationStatus): boolean;
    subscribe(listener: () => void): () => void;
    getSnapshot(): unknown;
    canShow(target: DEntryDelegationStatus): boolean;
    employeeName(target: DEntryDelegationStatus): string | undefined;
  },
) {
  const { selection } = directory;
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
            directory.isDenied(status) ||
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

  function Receipt({ id, disclosure }: { id: string; disclosure: Disclosure }) {
    const { selection } = directory;
    const owner = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
      () => null,
    );
    const snapshot = useSyncExternalStore(
      directory.subscribe,
      directory.getSnapshot,
    );
    // Older readers publish directory changes as their only read wake-up.
    // Keep their existing receipt visible while the fresh read is pending.
    const readerDirectory = read.getSnapshot ? undefined : snapshot;
    const observation = useSyncExternalStore(
      read.subscribe ?? subscribeNothing,
      () => read.getSnapshot?.(id),
    );
    const artifactGrants = useSyncExternalStore(
      read.subscribe ?? subscribeNothing,
      () => read.getArtifactsSnapshot?.(id),
    );
    const [artifactRevision, refreshArtifacts] = useState(0);
    const [receipt, setReceipt] = useState<{
      artifactRevision: number;
      status: DEntryDelegationStatus;
      grant?: AbortSignal;
      observation: AbortSignal | undefined;
      owner: EmployeeAccountActiveRoot;
    }>();
    const [failure, setFailure] = useState<{
      kind: 'denied' | 'temporary';
      observation: AbortSignal | undefined;
    }>();
    const [pending, setPending] = useState(false);
    const [notice, setNotice] = useState<{
      value: ConversationNotice;
      observation: AbortSignal | undefined;
    }>();
    const opening = useRef<AbortController>(undefined);
    const receiptGeneration = useRef(0);
    const currentReceipt =
      receipt &&
      receipt.owner === owner &&
      receipt.observation === observation &&
      !observation?.aborted
        ? receipt
        : undefined;
    const targetDenied = useSyncExternalStore(selection.subscribe, () =>
      Boolean(currentReceipt && directory.isDenied(currentReceipt.status)),
    );
    const canShow = (target: DEntryDelegationStatus) =>
      !directory.isDenied(target) &&
      (directory.canShow(target) || read.isTargetUncovered?.(target));
    const visible =
      currentReceipt &&
      !currentReceipt.owner.signal.aborted &&
      !currentReceipt.owner.root.signal.aborted &&
      !targetDenied &&
      !currentReceipt.grant?.aborted &&
      canShow(currentReceipt.status)
        ? currentReceipt.status
        : undefined;
    const mayHaveArtifacts =
      visible?.state === 'succeeded' &&
      visible.workspaceId !== owner?.root.target.workspaceId;
    const watchArtifacts = useRef(false);
    useEffect(() => {
      watchArtifacts.current = mayHaveArtifacts && disclosure.expanded;
    }, [mayHaveArtifacts, disclosure.expanded]);

    useEffect(() => {
      if (!owner || observation?.aborted) {
        setReceipt(undefined);
        return;
      }
      const source = owner;
      const stop = new AbortController();
      const active = AbortSignal.any([
        stop.signal,
        lifetime,
        source.signal,
        source.root.signal,
        ...(observation ? [observation] : []),
      ]);
      const generation = receiptGeneration.current;
      const currentAuthority = () =>
        !active.aborted &&
        selection.getSnapshot() === source &&
        generation === receiptGeneration.current;
      let timer: number | undefined;
      let retry = 1500;
      let receiptGrant: AbortSignal | undefined;
      let latest: DEntryDelegationStatus | undefined;
      const publishArtifacts = (
        references: readonly DelegatedArtifactReference[],
      ) =>
        artifactStatuses.dispatchEvent(
          new CustomEvent<ArtifactStatus>(id, {
            detail: { owner: source, references },
          }),
        );
      const clear = () => {
        window.clearTimeout(timer);
        publishArtifacts([]);
        setReceipt(undefined);
        setFailure({ kind: 'denied', observation });
      };
      const refreshOnWithdrawal = (event: Event) => {
        if (
          !read.getArtifactsSnapshot &&
          currentAuthority() &&
          event instanceof CustomEvent &&
          event.detail.owner === source
        )
          refreshArtifacts((revision) => revision + 1);
      };
      artifactWithdrawals.addEventListener(id, refreshOnWithdrawal);
      active.addEventListener('abort', clear, { once: true });
      const eventSource = ctx.sessions.binding(
        source.root.target.nativeSessionId as Parameters<
          typeof ctx.sessions.binding
        >[0],
      )?.eventSource;
      const boundary = () =>
        eventSource
          ?.getSnapshot()
          .entries.findLast(
            ({ event, type }) =>
              type === 'event' &&
              (event.type === 'turn/start' || event.type === 'turn/end'),
          )?.event.seq;
      let lastBoundary = boundary();
      const offEvents = eventSource?.subscribe(() => {
        const current = boundary();
        if (current === lastBoundary) return;
        lastBoundary = current;
        if (
          currentAuthority() &&
          latest?.state === 'succeeded' &&
          latest.workspaceId !== source.root.target.workspaceId
        )
          refreshArtifacts((revision) => revision + 1);
      });
      const offSelection = selection.subscribe(() => {
        if (
          selection.getSnapshot() !== source ||
          (latest && directory.isDenied(latest))
        )
          stop.abort();
      });
      const off = directory.subscribe(() => {
        if (!currentAuthority() || receiptGrant || !latest) return;
        receiptGrant = read.holdTarget?.(latest, active);
        if (receiptGrant)
          setReceipt({
            artifactRevision,
            status: latest,
            grant: receiptGrant,
            observation,
            owner: source,
          });
      });
      async function refresh() {
        if (!currentAuthority()) return;
        try {
          const startedAt = lastBoundary;
          const current = await read(id, active);
          if (!currentAuthority() || current.id !== id) return;
          if (directory.isDenied(current)) return stop.abort();
          latest = current;
          if (receiptGrant?.aborted) receiptGrant = undefined;
          receiptGrant = read.holdTarget?.(current, active) ?? receiptGrant;
          setReceipt({
            artifactRevision,
            status: current,
            grant: receiptGrant,
            observation,
            owner: source,
          });
          publishArtifacts(current.delegatedArtifacts ?? []);
          setFailure(undefined);
          retry = artifactReviewMs;
          if (terminal.has(current.state) && !watchArtifacts.current) {
            if (
              current.state === 'succeeded' &&
              current.workspaceId !== source.root.target.workspaceId &&
              startedAt !== lastBoundary
            )
              refreshArtifacts((revision) => revision + 1);
            return;
          }
        } catch (error) {
          if (!currentAuthority()) return;
          if (sessionHistoryDenied(error)) {
            publishArtifacts([]);
            latest = undefined;
            setReceipt(undefined);
            setFailure({ kind: 'denied', observation });
            return;
          }
          setFailure({ kind: 'temporary', observation });
          retry = Math.min(retry * 2, 15_000);
        }
        timer = window.setTimeout(() => {
          if (!latest || !terminal.has(latest.state) || watchArtifacts.current)
            void refresh();
        }, retry);
      }
      void refresh();
      return () => {
        off();
        offEvents?.();
        offSelection();
        artifactWithdrawals.removeEventListener(id, refreshOnWithdrawal);
        active.removeEventListener('abort', clear);
        stop.abort();
        window.clearTimeout(timer);
      };
    }, [artifactRevision, id, observation, owner, readerDirectory, selection]);

    useEffect(() => {
      if (!currentReceipt || visible) return;
      receiptGeneration.current++;
      setReceipt(undefined);
      setFailure({ kind: 'denied', observation });
    }, [currentReceipt, observation, visible]);

    useEffect(
      () => () => {
        opening.current?.abort();
        opening.current = undefined;
      },
      [],
    );

    async function openConversation(followWorkspace = false) {
      if (!visible || !owner || opening.current) return;
      const stop = new AbortController();
      opening.current = stop;
      const signal = AbortSignal.any([
        stop.signal,
        lifetime,
        owner.signal,
        owner.root.signal,
        ...(observation ? [observation] : []),
        ...(currentReceipt?.grant ? [currentReceipt.grant] : []),
      ]);
      // The Workbench fences the exact selection. A successful roster read
      // can itself publish a newer directory for that same selection.
      const cancelIfWithdrawn = () => {
        if (
          selection.getSnapshot() !== owner ||
          read.getSnapshot?.(id) !== observation ||
          !canShow(visible)
        )
          stop.abort();
      };
      const unsubscribe = read.subscribe?.(cancelIfWithdrawn);
      const unsubscribeSelection = selection.subscribe(cancelIfWithdrawn);
      const unsubscribeDirectory = directory.subscribe(cancelIfWithdrawn);
      setPending(true);
      setNotice(undefined);
      try {
        cancelIfWithdrawn();
        signal.throwIfAborted();
        const value = await open(
          visible,
          signal,
          followWorkspace,
          (active) => read.coverTarget?.(visible, active),
          observation,
        );
        if (value && !signal.aborted)
          setNotice({
            value,
            observation,
          });
      } catch (error) {
        if (signal.aborted) return;
        if (sessionHistoryDenied(error)) {
          receiptGeneration.current++;
          setReceipt(undefined);
          setFailure({ kind: 'denied', observation });
        } else setNotice({ value: 'unavailable', observation });
      } finally {
        unsubscribe?.();
        unsubscribeSelection();
        unsubscribeDirectory();
        if (opening.current === stop) {
          opening.current = undefined;
          setPending(false);
        }
      }
    }

    const name = visible && directory.employeeName(visible)?.trim();
    const feedback =
      visible && notice?.observation === observation
        ? notice?.value
        : undefined;
    const issue =
      failure?.observation === observation ? failure?.kind : undefined;
    const [label, dot] =
      !owner ||
      observation?.aborted ||
      issue === 'denied' ||
      (currentReceipt && !visible)
        ? (['已失去委派访问权限', 'warning'] as const)
        : !visible && issue === 'temporary'
          ? (['暂时无法查看委派', 'warning'] as const)
          : labels[visible?.state ?? 'queued'];
    const files = (visible?.delegatedArtifacts ?? []).filter(
      ({ id }) => !artifactGrants || artifactGrants.has(id),
    );
    const artifacts =
      currentReceipt?.artifactRevision === artifactRevision &&
      issue !== 'temporary'
        ? files
        : [];
    const expandable = !!visible?.result || files.length > 0;
    return (
      <div className={css.receipt} data-delegation-receipt={id}>
        <DisclosureRow
          icon={<StateDot state={dot} />}
          title={name ? `${name} · 团队任务` : '团队任务'}
          open={expandable && disclosure.expanded}
          expandable={expandable}
          onToggle={() => {
            if (!disclosure.expanded && mayHaveArtifacts)
              refreshArtifacts((revision) => revision + 1);
            disclosure.toggle();
          }}
          running={dot === 'ongoing'}
          expandOnRowClick
          keepContentWhenOpen
          titleClassName={css.title}
          contentLayoutClassName={css.heading}
          collapsedContent={<ReceiptStatus label={label} />}
          headerAccessory={
            visible && (
              <WorkbenchButton
                className={css.openButton}
                variant="outline"
                size="sm"
                aria-label={name ? `打开${name}的会话` : '打开同事的会话'}
                disabled={pending}
                onClick={() => void openConversation()}
              >
                查看会话
              </WorkbenchButton>
            )
          }
        >
          {visible?.result && (
            <div className={css.markdown}>
              <AssistantMarkdown
                text={visible.result}
                allowRemoteImages={false}
              />
            </div>
          )}
          {artifacts.length > 0 && (
            <div className={css.markdown}>
              {artifacts.map((artifact) => (
                <Button
                  key={artifact.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  title={artifact.fileName}
                  aria-label={`预览 ${artifact.fileName}`}
                  style={{ maxInlineSize: '100%' }}
                  onClick={() => {
                    if (
                      owner &&
                      selection.getSnapshot() === owner &&
                      !owner.signal.aborted &&
                      !currentReceipt?.grant?.aborted &&
                      canShow(visible!)
                    )
                      ctx.sidebarRight.openResource(
                        artifactAddress(id, artifact.id),
                        {
                          destination: 'sidebar',
                        },
                      );
                  }}
                >
                  <span className={css.title}>{artifact.fileName}</span>
                </Button>
              ))}
            </div>
          )}
        </DisclosureRow>
        {feedback && (
          <div className={css.notice} role="status">
            <span>
              {feedback === 'workspace'
                ? '当前工作区无法在右侧打开这段会话。'
                : '暂时无法在右侧打开这段会话。'}
            </span>
            {feedback === 'workspace' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => void openConversation(true)}
              >
                前往同事所在工作区
              </Button>
            )}
          </div>
        )}
      </div>
    );
  }
  function Card(props: ToolCallViewProps) {
    const readOnly = useContext(EmployeeDelegationReadOnly);
    const disclosure = props.useDisclosure();
    const { phase, block } = props;
    const status = (label: string, dot: StateDotState) => (
      <DisclosureRow
        icon={<StateDot state={dot} />}
        title="团队任务"
        open={false}
        expandable={false}
        onToggle={disclosure.toggle}
        running={dot === 'ongoing'}
        contentLayoutClassName={css.heading}
        collapsedContent={<ReceiptStatus label={label} />}
      />
    );
    if (phase !== 'result') return status('正在受理', 'ongoing');
    const meta = block.meta;
    const id = UuidSchema.safeParse(
      meta && typeof meta === 'object' && 'delegationId' in meta
        ? meta.delegationId
        : undefined,
    );
    if (id.success && !block.isError)
      return readOnly ? (
        status('已受理', 'done')
      ) : (
        <Receipt
          key={id.data.toLowerCase()}
          id={id.data.toLowerCase()}
          disclosure={disclosure}
        />
      );
    if (
      meta &&
      typeof meta === 'object' &&
      'state' in meta &&
      meta.state === 'uncertain'
    )
      return status('委派受理待核对', 'warning');
    if (block.isError && block.args.text('operation') === 'list')
      return status('暂时无法查询同事名单', 'error');
    if (
      block.isError &&
      block.args.text('operation') === 'delegate' &&
      !block.content.some(
        (part) => part.type === 'text' && definiteRefusals.has(part.text),
      )
    )
      return status('委派受理待核对', 'warning');
    return block.isError
      ? status('委派未受理', 'error')
      : status('已查询可委派的同事', 'done');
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

  ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: DEntryDelegationToolName },
      Card,
    ),
  );
}
