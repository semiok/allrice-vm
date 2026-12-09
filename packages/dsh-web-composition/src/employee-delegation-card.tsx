import type { Context } from '@deepseek-ai/cordis';
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import {
  DEntryDelegationToolName,
  UuidSchema,
  type DEntryDelegationStatus,
} from '@allrice/contracts';
import { useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { EmployeeDelegationReadOnly } from './employee-delegation-sidebar';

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

export function bindEmployeeDelegationCard(
  ctx: Context,
  read: DelegationReader,
  open: (target: DEntryDelegationStatus) => void,
  lifetime: AbortSignal,
  directory: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): unknown;
    canShow(target: DEntryDelegationStatus): boolean;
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
    return (
      <div>
        <Tag>
          {failed || observation?.aborted || (receipt && !visible)
            ? '暂时无法查看委派'
            : labels[visible?.state ?? 'queued']}
        </Tag>
        {visible?.result && <p>{visible.result}</p>}
        {visible && (
          <Button
            size="sm"
            onClick={async () => {
              const active = observation
                ? AbortSignal.any([lifetime, observation])
                : lifetime;
              try {
                const target = await read(id, active);
                if (
                  snapshot === directory.getSnapshot() &&
                  !active.aborted &&
                  target.id === id &&
                  directory.canShow(target)
                )
                  open(target);
              } catch {
                if (!active.aborted && snapshot === directory.getSnapshot()) {
                  setReceipt(undefined);
                  setFailed(true);
                }
              }
            }}
          >
            打开同事的会话
          </Button>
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
