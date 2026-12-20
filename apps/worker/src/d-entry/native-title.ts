import { dEntryProjectionChanges } from '@allrice/contracts';
import { z } from 'zod';

const titleControlFrame = z.union([
  z.object({
    type: z.literal('projection'),
    sessionId: z.string(),
    changes: dEntryProjectionChanges,
  }),
  z.object({
    type: z.literal('baseline'),
    value: z.object({
      projections: z.record(
        z.string(),
        z.object({ values: z.record(z.string(), z.unknown()) }),
      ),
    }),
  }),
]);

/** Only hints to resolve registered native roots. Never write payloads. */
export function controlTitleTargets(frame: unknown): string[] {
  const parsed = titleControlFrame.safeParse(frame);
  if (!parsed.success) return [];
  const value = parsed.data;
  if (value.type === 'projection') {
    const carriesTitle = value.changes.some(
      ({ key, val }) =>
        key === 'title' && typeof val === 'string' && val.trim(),
    );
    return carriesTitle ? [value.sessionId] : [];
  }
  return Object.entries(value.value.projections).flatMap(([id, projection]) =>
    typeof projection.values.title === 'string' && projection.values.title
      ? [id]
      : [],
  );
}

const rootSnapshot = z.object({
  type: z.literal('snapshot'),
  header: z.object({ id: z.string() }),
  projections: z.object({ values: z.object({ title: z.string().min(1) }) }),
});

/** An existing title can arrive when follow loads a previously cold session. */
export function snapshotTitleTarget(frame: unknown) {
  const parsed = rootSnapshot.safeParse(frame);
  return parsed.success ? parsed.data.header.id : undefined;
}
