import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { TransactionSql } from 'postgres';
import {
  NativeCalendarArmSchema,
  NativeCalendarMutationSchema,
  NativeCalendarPeriodSchema,
  NativeCalendarStateError,
  calendarControlIdentity,
  validateCalendarTask,
  type NativeCalendarMutation,
  type NativeCalendarSnapshot,
} from './native-schedule-calendar-state.ts';
import {
  NativeOnceStateError,
  nativeOnceDigest,
  prepareNativeOnceMutation,
  verifyExactNativeOnceCommit,
  type NativeOnceControl,
  type NativeOnceJournal,
  type NativeOnceReference,
  type NativeOnceSnapshot,
  type NativeOnceTask,
  type NativeOnceWriter,
} from './native-schedule-once-state.ts';
import {
  NativeRecurringRevisionSchema,
  NativeRecurringStateError,
  prepareNativeRecurringMutation,
  recurringControlIdentity,
  type NativeRecurringSnapshot,
} from './native-schedule-recurring-state.ts';
import { parseNativeRecurringPartitionRows } from './native-schedule-recurring-loader.ts';
import {
  NativeOnceSqlError,
  type createNativeScheduleControlSqlStore,
} from './native-schedule-control-sql.ts';

type CalendarRetirement = Extract<
  NativeCalendarMutation,
  { action: 'retire_task' }
>;
type DeleteMutation =
  | { kind: 'delete_task'; controlId: string; nativeTaskId: string }
  | CalendarRetirement;

export type NativeScheduleV2Deletion = {
  commandId: string | null; // null only for an immutable calendar retirement intent
  write: { writeId: string; digest: string; mutation: DeleteMutation };
};
type Evidence = 'committed' | 'absent' | 'unknown';
type BatchProof = { count: number; digest: string };
function batchProof(batch: readonly NativeScheduleV2Deletion[]): BatchProof {
  const members = batch.map(({ commandId, write }) => [
    write.writeId,
    write.digest,
    commandId,
  ]);
  return {
    count: members.length,
    digest:
      'sha256:' +
      createHash('sha256').update(JSON.stringify(members)).digest('hex'),
  };
}
type Fence = Pick<
  ReturnType<typeof createNativeScheduleControlSqlStore>,
  'bounded' | 'partition' | 'requireActive' | 'readiness' | 'asWriterRow'
>;
type Snapshot =
  | (NativeOnceSnapshot & { control: NativeOnceControl & { kind?: never } })
  | NativeRecurringSnapshot
  | NativeCalendarSnapshot;
type LockedRow = {
  control_id: string;
  snapshot: Snapshot;
  immutable: unknown;
  snapshot_version: string;
  configuration: unknown;
};
type Retirement = {
  retirement_id: string;
  arm_id: string;
  native_task_id: string;
  task_snapshot: unknown;
  task_digest: string;
  write_id: string;
  control_id: string;
};
type Plan = {
  write_id: string;
  write_digest: string;
  mutation: DeleteMutation;
  control_id: string;
  snapshot_version: string;
  after_snapshot: Snapshot;
  after_digest: string;
  journal: unknown;
  retirement?: Retirement;
};
type Entry = Omit<Plan, 'snapshot_version' | 'retirement'> & {
  writer_owner_id: string;
  writer_epoch: string;
  writer_token_digest: string;
  reference: NativeOnceReference;
  partition_reference: NativeOnceReference;
  immutable: unknown;
  retirement: Retirement | null;
};

const invalid = (): never => {
  throw new NativeOnceSqlError('delete_batch_invalid');
};

function checked(
  writer: NativeOnceWriter,
  deletions: NativeScheduleV2Deletion[],
) {
  const writes = new Set<string>();
  const tasks = new Set<string>();
  for (const { commandId, write } of deletions) {
    const m = write.mutation;
    if (
      !write.writeId ||
      write.writeId.length > 512 ||
      write.digest !== nativeOnceDigest(m) ||
      writes.has(write.writeId) ||
      tasks.has(m.nativeTaskId)
    )
      invalid();
    if (m.kind === 'calendar') {
      if (
        writer.partitionId !== 'allrice-recurring-v1' ||
        commandId !== null ||
        m.action !== 'retire_task' ||
        !NativeCalendarMutationSchema.safeParse(m).success
      )
        invalid();
    } else if (
      m.kind !== 'delete_task' ||
      !commandId ||
      !m.controlId ||
      !m.nativeTaskId
    )
      invalid();
    writes.add(write.writeId);
    tasks.add(m.nativeTaskId);
  }
}

/** Activated only by a V2 caller. It writes the existing control/retirement
 * ledgers and uses the same 0218 fence; no new snapshot, writer, or queue.
 * Delete authority is the already committed pending command or retirement
 * intent. In particular, revoking content access must not undo retirement. */
export function createNativeScheduleV2DeleteSql(options: {
  partitionId: string;
  reference: NativeOnceReference;
  base: Fence;
  decodeTask: (value: unknown) => NativeOnceTask;
  calendarEnabled?: boolean;
}) {
  const { base, partitionId } = options;
  const reference = structuredClone(options.reference);
  const once = partitionId === 'allrice-once-v1';
  const prefix = once ? 'allrice_native_once' : 'allrice_native_recurring';
  const controls = prefix + '_controls';
  const journal = prefix + '_journal';
  const immutable = once ? 'immutable_control' : 'immutable_identity';
  const identity = (writer: NativeOnceWriter) => ({
    partitionId,
    ownerId: writer.ownerId,
    epoch: writer.epoch,
    tokenDigest: nativeOnceDigest(writer.token),
  });

  function calendarRows(tx: TransactionSql, retirementIds: string[]) {
    return tx<
      {
        retirement_id: string;
        record_digest: string;
        period: unknown;
        arm: unknown;
      }[]
    >`
      select i.retirement_id, i.record_digest,
        allrice_native_calendar_period_json(p) as period,
        allrice_native_calendar_arm_json(a) as arm
      from allrice_native_calendar_retirement_intents i
      join allrice_native_calendar_arms a using (arm_id)
      join allrice_native_calendar_periods p on p.period_id=a.period_id
        and p.business_decision_id=i.decision_id
      where p.partition_id=${partitionId} and i.retirement_id in ${tx(retirementIds)}
        and a.native_task_id=i.native_task_id
        and not exists (select 1 from allrice_native_calendar_retirements d
          where d.retirement_id=i.retirement_id)`;
  }

  async function exact(
    tx: TransactionSql,
    w: NativeOnceWriter,
    batch: NativeScheduleV2Deletion[],
  ): Promise<Evidence> {
    const rows = await tx<Entry[]>`
      select j.*, p.reference as partition_reference, c.${tx(immutable)} as immutable,
        ${once ? tx`null::jsonb` : tx`to_jsonb(d)`} as retirement
      from ${tx(journal)} j
      join allrice_native_once_partitions p using (partition_id)
      join ${tx(controls)} c using (partition_id, control_id)
      ${
        once
          ? tx``
          : tx`left join allrice_native_calendar_retirements d
        on d.retirement_id=case when j.mutation->>'action'='retire_task'
          then (j.mutation->>'retirementId')::uuid end
        and d.partition_id=j.partition_id and d.control_id=j.control_id and d.write_id=j.write_id`
      }
      where j.partition_id=${partitionId} and j.write_id in ${tx(batch.map(({ write }) => write.writeId))}`;
    if (rows.length === 0) return 'absent';
    if (rows.length !== batch.length) return 'unknown';
    const byWrite = new Map(rows.map((row) => [row.write_id, row]));
    const fence = identity(w);
    const proof = batchProof(batch);
    for (const { commandId, write } of batch) {
      const row = byWrite.get(write.writeId);
      const mutation = write.mutation;
      if (
        !row ||
        row.control_id !== mutation.controlId ||
        row.write_digest !== write.digest ||
        !equal(row.mutation, mutation) ||
        row.writer_owner_id !== fence.ownerId ||
        Number(row.writer_epoch) !== fence.epoch ||
        row.writer_token_digest !== fence.tokenDigest ||
        !equal(row.reference, reference) ||
        !equal(row.partition_reference, reference) ||
        row.after_digest !== nativeOnceDigest(row.after_snapshot) ||
        !equal((row.journal as { batch?: BatchProof }).batch, proof)
      )
        return 'unknown';
      const c = row.after_snapshot.control;
      if (c.partitionId !== partitionId || c.controlId !== mutation.controlId)
        return 'unknown';
      if (
        mutation.kind === 'delete_task' &&
        (c.kind === 'calendar' ||
          c.command.id !== commandId ||
          c.command.kind !== 'delete' ||
          c.command.status !== 'pending' ||
          !c.taskDeleted ||
          c.nativeTaskId !== mutation.nativeTaskId ||
          row.after_snapshot.task !== null)
      )
        return 'unknown';
      if (once) {
        if (
          verifyExactNativeOnceCommit(
            w,
            write as NativeScheduleV2Deletion['write'] & {
              mutation: Extract<DeleteMutation, { kind: 'delete_task' }>;
            },
            {
              kind: 'found',
              journal: row.journal as NativeOnceJournal,
              committedSnapshot: row.after_snapshot as NativeOnceSnapshot,
              immutableControl: row.immutable as NativeOnceControl,
              reference,
              occurrence: null,
            },
          ) !== 'committed'
        )
          return 'unknown';
        continue;
      }
      const entry = row.journal as {
        writer: unknown;
        reference: unknown;
        write: unknown;
        identity: unknown;
        afterDigest: string;
        receiptLinks: unknown;
        calendarLinks?: unknown;
        retirement?: unknown;
      };
      if (
        !equal(entry.writer, fence) ||
        !equal(entry.reference, reference) ||
        !equal(entry.write, write) ||
        !equal(entry.identity, row.immutable) ||
        entry.afterDigest !== row.after_digest ||
        !equal(entry.receiptLinks, [])
      )
        return 'unknown';
      if (mutation.kind === 'calendar') {
        const d = row.retirement;
        if (
          c.kind !== 'calendar' ||
          !equal(calendarControlIdentity(c), row.immutable) ||
          !equal(entry.calendarLinks, []) ||
          !d ||
          d.arm_id !== mutation.armId ||
          d.native_task_id !== mutation.nativeTaskId ||
          d.task_digest !== mutation.taskDigest ||
          nativeOnceDigest(d.task_snapshot) !== d.task_digest ||
          !equal(entry.retirement, {
            retirementId: mutation.retirementId,
            armId: d.arm_id,
            nativeTaskId: d.native_task_id,
            taskDigest: d.task_digest,
            task: d.task_snapshot,
          })
        )
          return 'unknown';
      } else if (
        c.kind !== 'recurring' ||
        !equal(recurringControlIdentity(c), row.immutable)
      ) {
        return 'unknown';
      }
    }
    return 'committed';
  }

  function prepare(
    given: NativeOnceWriter,
    input: readonly NativeScheduleV2Deletion[],
  ) {
    const writer = structuredClone(given);
    const batch = [...structuredClone(input)];
    if (
      (partitionId !== 'allrice-once-v1' &&
        partitionId !== 'allrice-recurring-v1') ||
      writer.partitionId !== partitionId ||
      batch.length > 10_000
    )
      invalid();
    checked(writer, batch);
    return { writer, batch };
  }

  return {
    /** A read-only snapshot of the selected, authorized retirement intents.
     * Commit still verifies the active Writer, task and exact arm versions. */
    async readCalendarRetirementBatch(
      writer: NativeOnceWriter,
      requested: readonly CalendarRetirement[],
    ) {
      if (
        once ||
        !options.calendarEnabled ||
        writer.partitionId !== partitionId ||
        requested.length === 0 ||
        requested.length > 10_000
      )
        invalid();
      const requests = new Map(requested.map((m) => [m.retirementId, m]));
      if (requests.size !== requested.length) invalid();
      return base.bounded(async (tx) => {
        const rows = await calendarRows(tx, [...requests.keys()]);
        if (rows.length !== requests.size) invalid();
        return new Map(
          rows.map((row) => {
            const m = requests.get(row.retirement_id) ?? invalid();
            const period = NativeCalendarPeriodSchema.parse(row.period);
            const arm = NativeCalendarArmSchema.parse(row.arm);
            if (
              period.controlId !== m.controlId ||
              period.periodId !== m.periodId ||
              arm.armId !== m.armId ||
              arm.nativeTaskId !== m.nativeTaskId ||
              arm.taskSnapshot === null
            )
              invalid();
            return [
              row.retirement_id,
              {
                expectedArmVersion: arm.snapshotVersion,
                taskDigest: nativeOnceDigest(arm.taskSnapshot),
              },
            ] as const;
          }),
        );
      }, true);
    },
    async readExactDeleteBatch(
      given: NativeOnceWriter,
      input: readonly NativeScheduleV2Deletion[],
    ) {
      try {
        const { writer, batch } = prepare(given, input);
        if (!batch.length) return 'committed' as const;
        return await base.bounded((tx) => exact(tx, writer, batch), true);
      } catch {
        return 'unknown' as const;
      }
    },
    async commitDeleteBatch(
      given: NativeOnceWriter,
      input: readonly NativeScheduleV2Deletion[],
    ): Promise<'committed' | 'rejected'> {
      try {
        const { writer, batch } = prepare(given, input);
        if (!batch.length) return 'committed';
        return await base.bounded(async (tx) => {
          // Native-only cleanup: no automation rows are written or locked.
          // Product pause/delete already cleared next_run_at before issuing
          // the delete command. Lock the partition then controls in PK order.
          const partition = await base.partition(tx, 'update');
          const prior = await exact(tx, writer, batch);
          if (prior === 'committed') return prior;
          if (prior !== 'absent') invalid();
          const now = await base.requireActive(tx, partition, writer);
          const proof = batchProof(batch);
          const ids = [
            ...new Set(batch.map(({ write }) => write.mutation.controlId)),
          ];
          const rows = await tx<LockedRow[]>`
            select c.control_id, c.snapshot, c.snapshot_version, c.${tx(immutable)} as immutable,
              ${once ? tx`null::jsonb` : tx`v.configuration`} as configuration
            from ${tx(controls)} c
            ${
              once
                ? tx``
                : tx`left join allrice_native_recurring_versions v
              on v.automation_id=c.automation_id and v.revision=(c.snapshot->'control'->>'revision')::bigint`
            }
            where c.partition_id=${partitionId} and c.control_id in ${tx(ids)}
            order by c.control_id for update of c`;
          if (rows.length !== ids.length) invalid();
          if (!once)
            parseNativeRecurringPartitionRows(
              rows.map((r) => ({ ...r, immutable_identity: r.immutable })),
              reference,
              options.calendarEnabled === true,
            );
          const byControl = new Map(rows.map((r) => [r.control_id, r]));
          const calendarIds = batch.flatMap(({ write: { mutation: m } }) =>
            m.kind === 'calendar' ? [m.retirementId] : [],
          );
          // Closed periods and retirement intents are immutable. Arm version
          // and task digest are checked here and again by the deferred PG fence.
          const candidates = calendarIds.length
            ? await calendarRows(tx, calendarIds)
            : [];
          const byRetirement = new Map(
            candidates.map((r) => [r.retirement_id, r]),
          );
          const common = {
            writer,
            readiness: base.readiness(partition!),
            writerRow: base.asWriterRow(partition!),
            dbNowMs: now,
            reference,
            decodeTask: options.decodeTask,
          };
          const plans = batch.map(({ commandId, write }): Plan => {
            const m = write.mutation;
            const row = byControl.get(m.controlId) ?? invalid();
            const c = row.snapshot.control;
            const prepared = {
              write_id: write.writeId,
              write_digest: write.digest,
              mutation: m,
              control_id: row.control_id,
              snapshot_version: row.snapshot_version,
            };
            if (m.kind === 'calendar') {
              const fact = byRetirement.get(m.retirementId) ?? invalid();
              const period = NativeCalendarPeriodSchema.parse(fact.period);
              const arm = NativeCalendarArmSchema.parse(fact.arm);
              if (
                c.kind !== 'calendar' ||
                period.controlId !== m.controlId ||
                period.periodId !== m.periodId ||
                arm.armId !== m.armId ||
                arm.nativeTaskId !== m.nativeTaskId ||
                arm.snapshotVersion !== m.expectedArmVersion
              )
                return invalid();
              const task = validateCalendarTask(
                c,
                period,
                arm,
                arm.taskSnapshot,
                options.decodeTask,
              );
              if (
                nativeOnceDigest(task) !== m.taskDigest ||
                nativeOnceDigest(task.record) !== fact.record_digest
              )
                return invalid();
              const retirement = {
                retirement_id: m.retirementId,
                arm_id: m.armId,
                native_task_id: m.nativeTaskId,
                task_snapshot: task,
                task_digest: m.taskDigest,
                write_id: write.writeId,
                control_id: c.controlId,
              };
              const afterDigest = nativeOnceDigest(row.snapshot);
              return {
                ...prepared,
                after_snapshot: row.snapshot,
                after_digest: afterDigest,
                retirement,
                journal: {
                  batch: proof,
                  writer: identity(writer),
                  reference,
                  write,
                  identity: calendarControlIdentity(c),
                  beforeDigest: nativeOnceDigest({ control: c, period, arm }),
                  afterDigest,
                  calendarLinks: [],
                  receiptLinks: [],
                  retirement: {
                    retirementId: m.retirementId,
                    armId: m.armId,
                    nativeTaskId: m.nativeTaskId,
                    taskDigest: m.taskDigest,
                    task,
                  },
                },
              };
            }
            if (
              c.kind === 'calendar' ||
              c.command.id !== commandId ||
              !row.snapshot.task ||
              c.taskDeleted
            )
              return invalid();
            const deletion = { ...write, mutation: m };
            const planned = once
              ? prepareNativeOnceMutation({
                  ...common,
                  before: row.snapshot as NativeOnceSnapshot,
                  write: deletion,
                })
              : prepareNativeRecurringMutation({
                  ...common,
                  before: row.snapshot as NativeRecurringSnapshot,
                  write: deletion,
                  revisions: new Map([
                    [
                      c.revision,
                      NativeRecurringRevisionSchema.parse(row.configuration),
                    ],
                  ]),
                });
            return {
              ...prepared,
              after_snapshot: planned.after,
              after_digest: planned.journal.afterDigest,
              journal: { ...planned.journal, batch: proof },
            };
          });
          const tombstones = plans.filter((plan) => !plan.retirement);
          if (tombstones.length) {
            const updated = await tx`
              update ${tx(controls)} c set snapshot=p.after_snapshot, snapshot_version=c.snapshot_version+1
              from jsonb_to_recordset(${tx.json(JSON.parse(JSON.stringify(tombstones)))})
                as p(control_id ${once ? tx`text` : tx`uuid`}, snapshot_version bigint, after_snapshot jsonb)
              where c.partition_id=${partitionId} and c.control_id=p.control_id
                and c.snapshot_version=p.snapshot_version returning c.control_id`;
            if (updated.length !== tombstones.length) invalid();
          }
          const retired = plans.flatMap(({ retirement }) =>
            retirement ? [retirement] : [],
          );
          if (retired.length)
            await tx`
            insert into allrice_native_calendar_retirements
              (retirement_id, arm_id, partition_id, control_id, native_task_id, task_snapshot, task_digest, write_id)
            select retirement_id, arm_id, ${partitionId}, control_id, native_task_id, task_snapshot, task_digest, write_id
            from jsonb_to_recordset(${tx.json(JSON.parse(JSON.stringify(retired)))})
              as d(retirement_id uuid, arm_id uuid, control_id uuid, native_task_id text, task_snapshot jsonb, task_digest text, write_id text)
            order by arm_id`;
          await tx`
            insert into ${tx(journal)}
              (partition_id, write_id, control_id, writer_owner_id, writer_epoch, writer_token_digest, reference, write_digest, mutation, journal, after_snapshot, after_digest)
            select ${partitionId}, write_id, control_id, ${writer.ownerId}, ${writer.epoch}, ${identity(writer).tokenDigest},
              ${tx.json(JSON.parse(JSON.stringify(reference)))}, write_digest, mutation, journal, after_snapshot, after_digest
            from jsonb_to_recordset(${tx.json(JSON.parse(JSON.stringify(plans)))})
              as p(write_id text, control_id ${once ? tx`text` : tx`uuid`}, write_digest text, mutation jsonb, journal jsonb, after_snapshot jsonb, after_digest text)
            order by control_id, write_id`;
          await base.requireActive(tx, partition, writer);
          return 'committed';
        });
      } catch (error) {
        if (
          error instanceof NativeOnceStateError ||
          error instanceof NativeRecurringStateError ||
          error instanceof NativeCalendarStateError ||
          error instanceof NativeOnceSqlError ||
          (error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'P1920')
        )
          return 'rejected';
        throw error;
      }
    },
  };
}
