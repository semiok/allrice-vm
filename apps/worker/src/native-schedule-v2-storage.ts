import { isDeepStrictEqual } from 'node:util';
import type {
  ScheduleDeliveryReceipt,
  ScheduleDeliveryRecord,
  ScheduleTask,
} from '@deepseek-ai/dsh-schedule';
import type { SessionId } from '@deepseek-ai/dsh-session';

// Public Schedule / Storage Domain contract measured against 0.3.0-rc.4.
// This is independent of AllRice's workspace KV unitVersion, control profile,
// PG snapshot_version and the 0218 Writer Epoch.
export const nativeScheduleV2DomainVersion = 2;

export interface NativeScheduleV2Descriptor {
  name: string;
  version: number;
  compatibleVersions?: readonly number[];
  tables: readonly string[];
  hasGlobal: boolean;
  layout?: 'single' | 'per-record';
}

export function matchesNativeScheduleV2Domain(d: NativeScheduleV2Descriptor) {
  return (
    d.name === 'schedule' &&
    d.version === nativeScheduleV2DomainVersion &&
    isDeepStrictEqual(d.compatibleVersions, [1]) &&
    d.hasGlobal === false &&
    (d.layout === undefined || d.layout === 'single') &&
    isDeepStrictEqual(d.tables, ['tasks'])
  );
}

type Receipt = NonNullable<ScheduleTask['lastDelivery']> & {
  targetSessionId: string;
  prompt?: string;
};
type ProjectedTask = {
  record: ScheduleTask['record'] | { kind: 'rrule'; id: string };
  target: { kind: string; sessionId?: string };
  involvedSessionIds: readonly string[];
  status: 'active' | 'paused' | 'ended';
  createdAt?: string;
  updatedAt?: string;
  lastDelivery?: Receipt;
  deliveryHistory: {
    records: Receipt[];
    earlierRecordsUnavailable: boolean;
    earlierRecordsPruned: boolean;
  };
  pendingDelivery?: unknown;
};
// Stable workspace and PG shape. The native V2 shape is produced only
// at the storage boundary so older releases keep readable Task documents.
type ControlReceipt = Omit<ScheduleDeliveryRecord, 'targetSessionId'>;
export type ControlTask = {
  sessionId: SessionId;
  record: ScheduleTask['record'];
  status: 'active' | 'inactive';
  createdAt?: string;
  updatedAt?: string;
  lastDelivery?: Omit<ScheduleDeliveryReceipt, 'targetSessionId'>;
  deliveryHistory?: {
    records: ControlReceipt[];
    earlierRecordsUnavailable: boolean;
    earlierRecordsPruned?: boolean;
  };
};

/** Resolve from the same approved V2 artifact as the Host. The public schema
 * owns legacy normalization, receipt defaults, time zones and RRULE parsing. */
export function createNativeScheduleV2Codec(upstream: {
  scheduleDomain: {
    name: string;
    version: number;
    compatibleVersions?: readonly number[];
    tables: { tasks: { valueSchema: { parse(raw: unknown): unknown } } };
    global?: unknown;
    layout?: 'single' | 'per-record';
  };
  StorageError: new (
    code: 'unknown-state' | 'closed',
    message: string,
  ) => Error;
}) {
  const { scheduleDomain, StorageError } = upstream;
  if (
    !matchesNativeScheduleV2Domain({
      ...scheduleDomain,
      tables: Object.keys(scheduleDomain.tables),
      hasGlobal: scheduleDomain.global !== undefined,
    })
  )
    throw Error('NATIVE_SCHEDULE_V2_DOMAIN_MISMATCH');
  const parse = (raw: unknown) =>
    scheduleDomain.tables.tasks.valueSchema.parse(raw) as ProjectedTask;
  const invalid = () => Error('NATIVE_SCHEDULE_V2_CONTROL_TASK_INVALID');

  function toControlTask(task: ProjectedTask): ControlTask {
    const id = task.target.sessionId;
    // Our approved control Host has a fixed Session. A public V2 target may
    // create Sessions or involve other Sessions, neither is a control target.
    // V2 still supports the fixed-rule forms; arbitrary RRULE enrollment
    // requires a product rule/revision and cannot borrow an existing binding.
    if (
      task.target.kind !== 'session' ||
      !id ||
      !isDeepStrictEqual(task.involvedSessionIds, [id]) ||
      task.pendingDelivery !== undefined ||
      !['at', 'every', 'daily', 'weekly'].includes(task.record.kind) ||
      task.status === 'paused' ||
      (task.status === 'ended') !==
        (task.record.kind === 'at' && task.lastDelivery !== undefined)
    )
      throw invalid();
    function receipt<T extends Receipt>(value: T) {
      const { targetSessionId, ...retained } = value;
      if (targetSessionId !== id) throw invalid();
      return retained;
    }
    return {
      sessionId: id as SessionId,
      record: task.record as ScheduleTask['record'],
      status: task.status === 'ended' ? 'inactive' : 'active',
      ...(task.createdAt === undefined ? {} : { createdAt: task.createdAt }),
      ...(task.updatedAt === undefined ? {} : { updatedAt: task.updatedAt }),
      ...(task.lastDelivery
        ? { lastDelivery: receipt(task.lastDelivery) }
        : {}),
      deliveryHistory: {
        ...task.deliveryHistory,
        records: task.deliveryHistory.records.map(receipt),
      },
    };
  }

  return {
    /** Validates AllRice's canonical PG Task without restamping or backfilling
     * legacy receipt documents. The PG planners still prove the control/arm. */
    decodeControlTask(raw: unknown): ControlTask {
      const stored = raw as ControlTask;
      const decoded = toControlTask(parse(raw));
      if (stored.deliveryHistory === undefined) delete decoded.deliveryHistory;
      else if (
        stored.deliveryHistory.earlierRecordsPruned === undefined &&
        decoded.deliveryHistory?.earlierRecordsPruned === false
      )
        delete decoded.deliveryHistory.earlierRecordsPruned;
      if (!isDeepStrictEqual(decoded, stored)) throw invalid();
      return decoded;
    },
    fromDomainWrite(raw: unknown): ControlTask {
      // Legacy sessionId is a read compatibility field. The V2 write seam
      // requires the explicit scoped target supplied by its actual Host.
      if (
        !raw ||
        typeof raw !== 'object' ||
        !Object.hasOwn(raw, 'target') ||
        Object.hasOwn(raw, 'sessionId')
      )
        throw invalid();
      return toControlTask(parse(raw));
    },
    project(task: ControlTask, suppressed: boolean, calendar: boolean) {
      const decoded = parse(task);
      // A validated calendar arm is a single attempt. Even pre-history V1
      // rows have a complete zero-or-one receipt for that exact arm.
      return {
        ...decoded,
        ...(calendar && !task.deliveryHistory
          ? {
              deliveryHistory: {
                ...decoded.deliveryHistory,
                earlierRecordsUnavailable: false,
              },
            }
          : {}),
        status:
          suppressed && decoded.status === 'active' ? 'paused' : decoded.status,
      };
    },
    closed: () => new StorageError('closed', 'Schedule storage is closed'),
    unknownState: () =>
      new StorageError('unknown-state', 'Schedule batch commit is unknown'),
  };
}

export type NativeScheduleV2Codec = ReturnType<
  typeof createNativeScheduleV2Codec
>;
