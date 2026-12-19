import {
  scheduleDomain,
  type ScheduleCatalogEntry,
} from '@deepseek-ai/dsh-schedule';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { z } from 'zod';

const snapshot = z.strictObject({
  unit: z.strictObject({
    name: z.literal(scheduleDomain.name),
    version: z.union([z.literal(1), z.literal(scheduleDomain.version)]),
  }),
  global: z.null(),
  tables: z.strictObject({
    tasks: z.record(z.string(), z.unknown()),
  }),
});

/** Browser and wake surfaces are authorized for fixed Session tasks. */
export function isFixedSessionSchedule<
  T extends Pick<ScheduleCatalogEntry, 'target' | 'involvedSessionIds'>,
>(
  row: T,
): row is T & {
  target: Extract<ScheduleCatalogEntry['target'], { kind: 'session' }>;
} {
  return (
    row.target.kind === 'session' &&
    row.involvedSessionIds.length === 1 &&
    row.involvedSessionIds[0] === row.target.sessionId
  );
}

/** Native V2 owns validation and reads the retained V1 storage shape. */
export function projectNativeScheduleSnapshot(document: unknown) {
  if (document === null) return [];
  const { tables } = snapshot.parse(document);
  const catalog = Object.entries(tables.tasks).map(([key, value]) => {
    const task = scheduleDomain.tables.tasks.valueSchema.parse(value);
    if (key !== task.record.id)
      throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    return {
      ...task.record,
      target: task.target,
      involvedSessionIds: task.involvedSessionIds,
      status: task.status,
      ...(task.createdAt && { createdAt: task.createdAt }),
      ...(task.updatedAt && { updatedAt: task.updatedAt }),
      ...(task.lastDelivery !== undefined && {
        lastDelivery: task.lastDelivery,
      }),
    };
  });
  return TYPERT_REMOTE.methods['schedule/catalog'].result
    .create()
    .parse(
      catalog.sort(
        (a, b) =>
          a.scheduledAt.localeCompare(b.scheduledAt) ||
          a.id.localeCompare(b.id),
      ),
    );
}
