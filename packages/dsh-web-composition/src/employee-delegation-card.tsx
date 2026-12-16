import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  DisclosureRow,
  StateDot,
  Tag,
  TextShimmer,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import {
  DEntryDelegationToolName,
  UuidSchema,
  type DEntryDelegationStatus,
} from '@allrice/contracts';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AssistantMarkdown } from '../../../apps/web/app/chatflow/assistant-markdown';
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

type DelegationReader = ((
  id: string,
  signal: AbortSignal,
) => Promise<DEntryDelegationStatus>) & {
  subscribe?: (listener: () => void) => () => void;
  getSnapshot?: (id: string) => AbortSignal;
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

export function bindEmployeeDelegationCard(
  ctx: Context,
  read: DelegationReader,
  open: (
    target: DEntryDelegationStatus,
    signal: AbortSignal,
    followWorkspace: boolean,
  ) => Promise<ConversationNotice | undefined>,
  lifetime: AbortSignal,
  directory: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): unknown;
    canShow(target: DEntryDelegationStatus): boolean;
    employeeName(target: DEntryDelegationStatus): string | undefined;
  },
) {
  function Receipt({ id, disclosure }: { id: string; disclosure: Disclosure }) {
    const snapshot = useSyncExternalStore(
      directory.subscribe,
      directory.getSnapshot,
    );
    const observation = useSyncExternalStore(
      read.subscribe ?? subscribeNothing,
      () => read.getSnapshot?.(id),
    );
    const [receipt, setReceipt] = useState<{
      status: DEntryDelegationStatus;
      snapshot: unknown;
      observation: AbortSignal | undefined;
    }>();
    const [failure, setFailure] = useState<'denied' | 'temporary'>();
    const [pending, setPending] = useState(false);
    const [notice, setNotice] = useState<{
      value: ConversationNotice;
      snapshot: unknown;
      observation: AbortSignal | undefined;
    }>();
    const opening = useRef<AbortController>(undefined);
    const currentReceipt =
      receipt &&
      receipt.snapshot === snapshot &&
      receipt.observation === observation &&
      !observation?.aborted
        ? receipt.status
        : undefined;
    const visible =
      currentReceipt && directory.canShow(currentReceipt)
        ? currentReceipt
        : undefined;

    useEffect(() => {
      if (observation?.aborted) {
        setReceipt(undefined);
        setFailure('denied');
        return;
      }
      const stop = new AbortController();
      const active = AbortSignal.any([
        stop.signal,
        lifetime,
        ...(observation ? [observation] : []),
      ]);
      let timer: number | undefined;
      let retry = 1500;
      async function refresh() {
        if (active.aborted) return;
        try {
          const current = await read(id, active);
          if (
            active.aborted ||
            current.id !== id ||
            snapshot !== directory.getSnapshot()
          )
            return;
          setReceipt({ status: current, snapshot, observation });
          setFailure(undefined);
          retry = 1500;
          if (terminal.has(current.state)) return;
        } catch (error) {
          if (active.aborted) return;
          if (sessionHistoryDenied(error)) {
            setReceipt(undefined);
            setFailure('denied');
            return;
          }
          setFailure('temporary');
          retry = Math.min(retry * 2, 15_000);
        }
        timer = window.setTimeout(refresh, retry);
      }
      void refresh();
      return () => {
        stop.abort();
        window.clearTimeout(timer);
      };
    }, [id, observation, snapshot]);

    useEffect(
      () => () => {
        opening.current?.abort();
        opening.current = undefined;
      },
      [],
    );

    async function openConversation(followWorkspace = false) {
      if (!visible || opening.current) return;
      const stop = new AbortController();
      opening.current = stop;
      const signal = AbortSignal.any([stop.signal, lifetime]);
      // The Workbench fences the exact selection. A successful roster read
      // can itself publish a newer directory for that same selection.
      const cancelIfWithdrawn = () => {
        if (read.getSnapshot?.(id)?.aborted || !directory.canShow(visible))
          stop.abort();
      };
      const unsubscribe = read.subscribe?.(cancelIfWithdrawn);
      const unsubscribeDirectory = directory.subscribe(cancelIfWithdrawn);
      setPending(true);
      setNotice(undefined);
      try {
        cancelIfWithdrawn();
        signal.throwIfAborted();
        const value = await open(visible, signal, followWorkspace);
        if (value && !signal.aborted)
          setNotice({
            value,
            snapshot: directory.getSnapshot(),
            observation: read.getSnapshot?.(id),
          });
      } catch (error) {
        if (signal.aborted) return;
        if (sessionHistoryDenied(error)) {
          setReceipt(undefined);
          setFailure('denied');
        } else if (snapshot === directory.getSnapshot())
          setNotice({ value: 'unavailable', snapshot, observation });
      } finally {
        unsubscribe?.();
        unsubscribeDirectory();
        if (opening.current === stop) {
          opening.current = undefined;
          setPending(false);
        }
      }
    }

    const name = visible && directory.employeeName(visible)?.trim();
    const feedback =
      visible &&
      notice?.snapshot === snapshot &&
      notice?.observation === observation
        ? notice?.value
        : undefined;
    const [label, dot] =
      observation?.aborted ||
      failure === 'denied' ||
      (currentReceipt && !visible)
        ? (['已失去委派访问权限', 'warning'] as const)
        : failure === 'temporary'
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
              <Button
                type="button"
                className={css.openButton}
                size="sm"
                aria-label={name ? `打开${name}的会话` : '打开同事的会话'}
                disabled={pending}
                onClick={() => void openConversation()}
              >
                查看会话
              </Button>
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
