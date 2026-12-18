import type { Context } from '@deepseek-ai/cordis';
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
    const [receipt, setReceipt] = useState<{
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
      const clear = () => {
        window.clearTimeout(timer);
        setReceipt(undefined);
        setFailure({ kind: 'denied', observation });
      };
      active.addEventListener('abort', clear, { once: true });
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
            status: latest,
            grant: receiptGrant,
            observation,
            owner: source,
          });
      });
      async function refresh() {
        if (!currentAuthority()) return;
        try {
          const current = await read(id, active);
          if (!currentAuthority() || current.id !== id || receiptGrant?.aborted)
            return;
          if (directory.isDenied(current)) return stop.abort();
          latest = current;
          receiptGrant = read.holdTarget?.(current, active) ?? receiptGrant;
          setReceipt({
            status: current,
            grant: receiptGrant,
            observation,
            owner: source,
          });
          setFailure(undefined);
          retry = 1500;
          if (terminal.has(current.state)) return;
        } catch (error) {
          if (!currentAuthority()) return;
          if (sessionHistoryDenied(error)) {
            latest = undefined;
            setReceipt(undefined);
            setFailure({ kind: 'denied', observation });
            return;
          }
          setFailure({ kind: 'temporary', observation });
          retry = Math.min(retry * 2, 15_000);
        }
        timer = window.setTimeout(refresh, retry);
      }
      void refresh();
      return () => {
        off();
        offSelection();
        active.removeEventListener('abort', clear);
        stop.abort();
        window.clearTimeout(timer);
      };
    }, [id, observation, owner, readerDirectory, selection]);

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
    const expandable = !!visible?.result;
    return (
      <div className={css.receipt} data-delegation-receipt={id}>
        <DisclosureRow
          icon={<StateDot state={dot} />}
          title={name ? `${name} · 团队任务` : '团队任务'}
          open={expandable && disclosure.expanded}
          expandable={expandable}
          onToggle={disclosure.toggle}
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

  ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: DEntryDelegationToolName },
      Card,
    ),
  );
}
