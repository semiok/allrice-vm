import type { Context } from '@deepseek-ai/cordis';
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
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
import css from './employee-delegation-card.module.css';

const labels = {
  queued: '已受理，排队中',
  reserved: '正在准备',
  dispatching: '正在交给同事',
  running: '同事处理中',
  recovering: '正在恢复',
  uncertain: '结果待核对',
  succeeded: '已完成',
  failed: '未完成',
  cancelled: '已取消',
} as const;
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
  function Receipt({ id }: { id: string }) {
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
    const [failed, setFailed] = useState(false);
    const [pending, setPending] = useState(false);
    const [notice, setNotice] = useState<{
      value: ConversationNotice;
      snapshot: unknown;
      observation: AbortSignal | undefined;
    }>();
    const opening = useRef<AbortController>(undefined);
    const visible =
      receipt?.snapshot === snapshot &&
      receipt?.observation === observation &&
      receipt &&
      !observation?.aborted &&
      directory.canShow(receipt.status)
        ? receipt.status
        : undefined;

    useEffect(() => {
      if (observation?.aborted) {
        setReceipt(undefined);
        setFailed(true);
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
          setFailed(false);
          retry = 1500;
          if (terminal.has(current.state)) return;
        } catch (error) {
          if (active.aborted) return;
          setReceipt(undefined);
          setFailed(true);
          if (
            error instanceof Error &&
            error.name === 'DelegationStatusUnavailable'
          )
            return;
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
      const signal = AbortSignal.any([
        stop.signal,
        lifetime,
        ...(observation ? [observation] : []),
      ]);
      // An individual withdrawal can replace the snapshot while the original
      // observation signal still represents other authorized delegations.
      const cancelIfWithdrawn = () => {
        if (read.getSnapshot?.(id) !== observation) stop.abort();
      };
      const unsubscribe = read.subscribe?.(cancelIfWithdrawn);
      setPending(true);
      setNotice(undefined);
      try {
        cancelIfWithdrawn();
        signal.throwIfAborted();
        const value = await open(visible, signal, followWorkspace);
        if (value && !signal.aborted)
          setNotice({ value, snapshot: directory.getSnapshot(), observation });
      } catch {
        if (!signal.aborted && snapshot === directory.getSnapshot()) {
          setReceipt(undefined);
          setFailed(true);
        }
      } finally {
        unsubscribe?.();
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
    const state = visible?.state;
    return (
      <div className={css.card}>
        <div className={css.heading}>
          {name && <strong>{name}</strong>}
          <Tag>
            {failed || observation?.aborted || (receipt && !visible)
              ? '暂时无法查看委派'
              : labels[state ?? 'queued']}
          </Tag>
        </div>
        {visible?.result && (
          <details className={css.receipt}>
            <summary>查看任务回执</summary>
            <div className={css.markdown}>
              <AssistantMarkdown
                text={visible.result}
                allowRemoteImages={false}
              />
            </div>
          </details>
        )}
        {visible && (
          <div className={css.actions}>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void openConversation()}
            >
              <span className={css.actionLabel}>
                {name ? `打开${name}的会话` : '打开同事的会话'}
              </span>
            </Button>
            {feedback === 'workspace' && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void openConversation(true)}
              >
                前往同事所在工作区
              </Button>
            )}
          </div>
        )}
        {feedback && (
          <p className={css.notice} role="status">
            {feedback === 'workspace'
              ? '当前工作区无法在右侧打开这段会话。'
              : '暂时无法在右侧打开这段会话。'}
          </p>
        )}
      </div>
    );
  }
  function Card(props: ToolCallViewProps) {
    const readOnly = useContext(EmployeeDelegationReadOnly);
    const { phase, block } = props;
    if (phase !== 'result') return <Tag>正在受理</Tag>;
    const meta = block.meta;
    const id = UuidSchema.safeParse(
      meta && typeof meta === 'object' && 'delegationId' in meta
        ? meta.delegationId
        : undefined,
    );
    if (id.success && !block.isError)
      return readOnly ? (
        <Tag>已受理</Tag>
      ) : (
        <Receipt key={id.data.toLowerCase()} id={id.data.toLowerCase()} />
      );
    if (
      meta &&
      typeof meta === 'object' &&
      'state' in meta &&
      meta.state === 'uncertain'
    )
      return <Tag>委派受理待核对</Tag>;
    if (block.isError && block.args.text('operation') === 'list')
      return <Tag>暂时无法查询同事名单</Tag>;
    if (
      block.isError &&
      block.args.text('operation') === 'delegate' &&
      !block.content.some(
        (part) => part.type === 'text' && definiteRefusals.has(part.text),
      )
    )
      return <Tag>委派受理待核对</Tag>;
    return <Tag>{block.isError ? '委派未受理' : '已查询可委派的同事'}</Tag>;
  }

  ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: DEntryDelegationToolName },
      Card,
    ),
  );
}
