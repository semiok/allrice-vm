import { z } from 'zod';

export const threadDiagnosisCategories = [
  'platform',
  'external',
  'latency',
  'authorization',
] as const;
export const ThreadDiagnosisCategory = z.enum(threadDiagnosisCategories);
export const ThreadDiagnosisStatus = z.enum([
  'failed',
  'unknown',
  'canceled',
  'recovered',
]);
export const ThreadDiagnosticId = z.string().regex(/^[0-9a-f]{64}$/);
export const ThreadDiagnosticsCursor = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  id: ThreadDiagnosticId,
});
export const threadDiagnosticsMaxDays = 90;
export const threadDiagnosticsPeriodFits = (from: string, through: string) =>
  from <= through &&
  Date.parse(through) - Date.parse(from) <
    threadDiagnosticsMaxDays * 86_400_000;
export const ThreadDiagnosticsQuery = z
  .strictObject({
    from: z.iso.date(),
    through: z.iso.date(),
    organizationId: z.uuid().optional(),
    category: ThreadDiagnosisCategory.optional(),
    status: ThreadDiagnosisStatus.optional(),
    cursor: ThreadDiagnosticsCursor.optional(),
    summary: z.boolean().optional(),
  })
  .refine(({ from, through }) => threadDiagnosticsPeriodFits(from, through));

export const ThreadDiagnosticRow = z.strictObject({
  id: ThreadDiagnosticId,
  at: z.iso.datetime({ offset: true }),
  organizationId: z.uuid().nullable(),
  organizationName: z.string().nullable(),
  threadId: z.uuid().nullable(),
  category: ThreadDiagnosisCategory,
  status: ThreadDiagnosisStatus,
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  source: z.enum([
    'entry',
    'startup',
    'model',
    'mcp',
    'browser',
    'cancel',
    'ws',
  ]),
});

const PhaseDurations = z.record(z.string(), z.number().int().nonnegative());
export const ThreadTrajectory = z.strictObject({
  diagnostic: ThreadDiagnosticRow,
  journal: z.enum(['available', 'partial', 'unavailable', 'unbound']),
  events: z
    .array(
      z.strictObject({
        lane: z.enum(['prepare', 'input', 'model', 'tool']),
        kind: z.string().max(64),
        at: z.iso.datetime({ offset: true }).nullable(),
        durationMs: z.number().int().nonnegative().nullable(),
        code: z.string().max(64).nullable(),
        text: z.string().max(2_000).nullable(),
        phases: PhaseDurations.optional(),
        prompt: z
          .strictObject({
            bytes: z.number().int().nonnegative(),
            fingerprint: z.string().regex(/^[0-9a-f]{12}$/),
          })
          .optional(),
      }),
    )
    .max(640),
});

export type ThreadDiagnosisCategory = z.infer<typeof ThreadDiagnosisCategory>;
export type ThreadDiagnosisStatus = z.infer<typeof ThreadDiagnosisStatus>;
export type ThreadDiagnosticsQuery = z.infer<typeof ThreadDiagnosticsQuery>;
export type ThreadDiagnosticRow = z.infer<typeof ThreadDiagnosticRow>;
export type ThreadTrajectory = z.infer<typeof ThreadTrajectory>;

export const ThreadDiagnosticsResult = z.strictObject({
  totals: z
    .array(
      z.strictObject({
        category: ThreadDiagnosisCategory,
        count: z.number().int().nonnegative(),
      }),
    )
    .nullable(),
  count: z.number().int().nonnegative(),
  rows: z.array(ThreadDiagnosticRow).max(40),
  next: ThreadDiagnosticsCursor.nullable(),
});
export type ThreadDiagnosticsResult = z.infer<typeof ThreadDiagnosticsResult>;
