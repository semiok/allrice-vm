import type { z as Zod } from 'zod';

export const dEntryModelProjectionKeys = [
  'todos',
  'turnOutline',
  'subagent',
  'subagentCatalog',
  'userQuestions',
  'inbox',
] as const;

export type DEntryModelProjectionKey =
  (typeof dEntryModelProjectionKeys)[number];

export function isDEntryModelProjectionKey(
  value: unknown,
): value is DEntryModelProjectionKey {
  return dEntryModelProjectionKeys.some((key) => key === value);
}

/** Shared by the Web publisher and the sealed Guest journal. */
export function dEntryModelDisclosureProofSchema(z: typeof Zod) {
  return z
    .strictObject({
      unconfirmed: z.literal(true).optional(),
      teamGrantEpoch: z.uuid().optional(),
      teamHistorySubjects: z.array(z.uuid()).optional(),
      teamHistoryReturns: z
        .array(
          z.strictObject({
            runId: z.uuid(),
            preferenceRevision: z.int().nonnegative().optional(),
            memberIds: z.array(z.uuid()),
          }),
        )
        .optional(),
      returnFileProofIds: z.array(z.uuid()).optional(),
      liveLoginIds: z.array(z.uuid()).min(1).optional(),
    })
    .refine(({ teamGrantEpoch, teamHistorySubjects, teamHistoryReturns }) =>
      Boolean(
        teamGrantEpoch ||
        (!teamHistorySubjects?.length && !teamHistoryReturns?.length),
      ),
    );
}
