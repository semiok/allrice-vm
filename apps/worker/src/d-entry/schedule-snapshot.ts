import { scheduleDomain } from '@deepseek-ai/dsh-schedule';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { z } from 'zod';

const snapshot = z.strictObject({
  unit: z.strictObject({
    name: z.literal(scheduleDomain.name),
    version: z.literal(scheduleDomain.version),
  }),
  global: z.null(),
  tables: z.strictObject({
    tasks: z.record(z.string(), scheduleDomain.tables.tasks.valueSchema),
  }),
});

/** rc.2 catalog projection of durable active/ended records only. The domain
 * owns validation, including delivery receipts, historical status and IDs. */
export function projectNativeScheduleSnapshot(document: unknown) {
  if (document === null) return [];
  const { tables } = snapshot.parse(document);
  const catalog = Object.entries(tables.tasks).map(([key, task]) => {
    if (key !== task.record.id)
      throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    return {
      ...task.record,
      sessionId: task.sessionId,
      status: task.status,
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
