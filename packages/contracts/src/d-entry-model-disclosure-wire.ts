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

export const modelSourceHistoryLimit = 256;

export function modelSourceHistoryProofSchema(z: typeof Zod) {
  const record = z.strictObject({
    id: z.uuid(),
    revision: z.int().positive(),
  });
  return z.discriminatedUnion('kind', [
    record.extend({ kind: z.literal('topic') }),
    record.extend({ kind: z.literal('article') }),
    z.strictObject({
      kind: z.literal('quote'),
      encoded: z.string().min(1).max(2_048),
    }),
    z.strictObject({
      kind: z.literal('link'),
      url: z.string().min(1).max(2_048),
    }),
  ]);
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
      materialHistory: z
        .array(modelSourceHistoryProofSchema(z))
        .min(1)
        .max(modelSourceHistoryLimit)
        .optional(),
      brandMedia: z
        .strictObject({
          rootNativeSessionId: z.string().min(1).max(256),
          grant: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
          sources: z
            .array(modelSourceHistoryProofSchema(z))
            .min(1)
            .max(modelSourceHistoryLimit)
            .optional(),
        })
        .optional(),
      liveLoginIds: z.array(z.uuid()).min(1).optional(),
    })
    .refine(({ teamGrantEpoch, teamHistorySubjects, teamHistoryReturns }) =>
      Boolean(
        teamGrantEpoch ||
        (!teamHistorySubjects?.length && !teamHistoryReturns?.length),
      ),
    );
}
