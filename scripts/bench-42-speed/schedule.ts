import { check, idPattern, schedule } from './contracts.ts';
import type { RestartObserver } from './owner.ts';

export type ScheduleReceipt = {
  id: string;
  scheduledAt: string;
  afterSeconds: number;
};
export type ScheduleRead = {
  count?: number;
  failure?: string;
  failedEpochMs?: number;
  elapsedMs?: number;
  startedEpochMs: number;
  endedEpochMs?: number;
  activeThroughEpochMs?: number;
  concurrent?: boolean;
};
export type ScheduleEvidence = {
  receipt?: ScheduleReceipt & { elapsedMs: number; toolCallId: string };
  receiptBound?: true;
  paintedMs?: number;
  reconnected?: ScheduleRead;
  restarted?: ScheduleRead;
  failure?: string;
};

export function firstScheduleList(observe: RestartObserver) {
  let dispatched = false;
  let blocked = false;
  return (trace: string) => {
    if (dispatched) return;
    let firstDispatch: number | undefined;
    async function start(startedEpochMs: number) {
      firstDispatch = startedEpochMs;
      dispatched = true;
      await observe('schedule/list', 'start', { trace, startedEpochMs });
    }
    return {
      start,
      async finish(
        read: ScheduleRead | undefined,
        failure: string | undefined,
      ) {
        // A settled or failed RPC can reach the browser binding before its
        // batch dispatch mark, including when the context closes mid-batch.
        if (firstDispatch === undefined && read)
          await start(read.startedEpochMs);
        if (firstDispatch === undefined) {
          if (blocked) return;
          blocked = true;
        }
        const reason =
          read?.failure ??
          (read?.count === 1
            ? undefined
            : (failure ?? 'schedule-read-observation-incomplete'));
        await observe('schedule/list', reason ? 'error' : 'end', {
          trace,
          dispatched: firstDispatch !== undefined,
          startedEpochMs: read?.startedEpochMs ?? firstDispatch,
          endedEpochMs: read?.endedEpochMs ?? read?.failedEpochMs,
          elapsedMs: read?.elapsedMs,
          count: read?.count,
          failure: reason,
        });
      },
    };
  };
}

export function concurrentScheduleReads(width: number, reads: ScheduleRead[]) {
  const latestStart = Math.max(...reads.map((read) => read.startedEpochMs));
  return (
    width === 1 ||
    (reads.length === width &&
      reads.every((read) =>
        read.endedEpochMs === undefined
          ? (read.activeThroughEpochMs ?? -Infinity) >= latestStart
          : read.endedEpochMs > latestStart,
      ))
  );
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return;
  return value as Record<string, unknown>;
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

function record(
  value: unknown,
  sessionId: string | undefined,
  delaySeconds: number,
) {
  const row = object(parse(value));
  if (
    !row ||
    typeof row.id !== 'string' ||
    !row.id.startsWith('schedule-') ||
    !idPattern.test(row.id) ||
    (row.sessionId !== undefined &&
      row.sessionId !== sessionId &&
      sessionId !== undefined) ||
    row.title !== schedule.title ||
    row.prompt !== schedule.prompt ||
    row.kind !== 'after' ||
    row.afterSeconds !== delaySeconds ||
    typeof row.scheduledAt !== 'string' ||
    !Number.isFinite(Date.parse(row.scheduledAt)) ||
    new Date(row.scheduledAt).toISOString() !== row.scheduledAt
  )
    return;
  return {
    id: row.id,
    scheduledAt: row.scheduledAt,
    afterSeconds: delaySeconds,
  };
}

/** Unwrap the native tool's structured content, never a text confirmation. */
export function scheduleReceipt(
  value: unknown,
  sessionId?: string,
  delaySeconds = schedule.delaySeconds as number,
) {
  const input = parse(value);
  const wrapped = object(input);
  const result = Array.isArray(input)
    ? input
        .filter((part) => object(part)?.type === 'text')
        .map((part) => parse(object(part)?.text))
    : [input];
  const receipts = result.flatMap((item) => {
    const row = object(item);
    const receipt = record(row?.value ?? item, sessionId, delaySeconds);
    return receipt ? [receipt] : [];
  });
  if (
    wrapped?.isError === true ||
    receipts.length !== 1 ||
    Math.abs(
      Date.parse(receipts[0]!.scheduledAt) - Date.now() - delaySeconds * 1000,
    ) > 180_000
  )
    return;
  return receipts[0];
}

/** A fresh empty root should contain precisely the one created active record. */
export function verifyScheduleList(
  value: unknown,
  sessionId: string,
  receipt: ScheduleReceipt,
) {
  check(Array.isArray(value) && value.length === 1, 'schedule-list-not-unique');
  const task = record(value[0], sessionId, receipt.afterSeconds);
  check(
    task?.id === receipt.id && task.scheduledAt === receipt.scheduledAt,
    'schedule-list-binding-mismatch',
  );
  return value.length;
}

export function scheduleProviderInput(
  input: Record<string, unknown>[],
  tools: unknown,
  leg: number,
  previous?: { callId: string; itemId: string },
  delaySeconds = schedule.delaySeconds as number,
) {
  const calls = input.filter(({ type }) => type === 'function_call');
  const outputs = input.filter(({ type }) => type === 'function_call_output');
  if (leg === 1) {
    check(
      !calls.length &&
        !outputs.length &&
        Array.isArray(tools) &&
        tools.some(
          (tool) =>
            object(tool)?.type === 'function' &&
            object(tool)?.name === schedule.tool,
        ),
      'schedule-provider-initial-shape',
    );
    return;
  }
  const call = calls[0];
  const output = outputs[0];
  const args = object(parse(call?.arguments));
  check(
    leg === 2 &&
      calls.length === 1 &&
      outputs.length === 1 &&
      call?.name === schedule.tool &&
      previous &&
      call.call_id === previous.callId &&
      call.id === previous.itemId &&
      output?.call_id === call.call_id &&
      args?.title === schedule.title &&
      args.prompt === schedule.prompt &&
      args.after_seconds === delaySeconds,
    'schedule-provider-tool-chain',
  );
  const receipt = scheduleReceipt(output.output, undefined, delaySeconds);
  check(receipt, 'schedule-provider-receipt');
  return receipt;
}
