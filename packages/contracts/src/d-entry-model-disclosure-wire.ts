import type { z as Zod } from 'zod';

export const dEntryModelProjectionKeys = [
  'title',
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

// The native prompt journal retains the request ID as caller metadata.
// A forwarded occurrence carries the existing delegation operation ID.
const delegatedFileRequestPrefix = 'delegated-file:';
const delegationOperationId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export function dEntryDelegatedFileRequestId(id: string) {
  return delegatedFileRequestPrefix + id;
}

export function dEntryDelegatedFileProofId(requestId: string) {
  if (!requestId.startsWith(delegatedFileRequestPrefix)) return;
  const id = requestId.slice(delegatedFileRequestPrefix.length);
  if (delegationOperationId.test(id)) return id;
}

export function dEntryDelegatedFilePromptProof(source: unknown) {
  if (
    !source ||
    typeof source !== 'object' ||
    !('kind' in source) ||
    source.kind !== 'user' ||
    !('rpcId' in source) ||
    typeof source.rpcId !== 'string' ||
    !('principal' in source) ||
    !source.principal ||
    typeof source.principal !== 'object' ||
    !('kind' in source.principal) ||
    source.principal.kind !== 'allrice-d-entry'
  )
    return;
  return dEntryDelegatedFileProofId(source.rpcId);
}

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
      derived: z.literal(true).optional(),
    }),
    z.strictObject({
      kind: z.literal('link'),
      url: z.string().min(1).max(2_048),
    }),
  ]);
}

export const mcpModelHistoryLimit = 128;

export function mcpModelHistoryPinSchema(z: typeof Zod) {
  return z.strictObject({
    workspaceId: z.uuid(),
    employeeInstanceId: z.uuid(),
    appKey: z.enum(['feishu', 'notion', 'github', 'linear', 'gmail']),
    generation: z.int().positive(),
    feishuAppId: z.string().min(1).max(256).optional(),
    feishuRevision: z.int().nonnegative().optional(),
    feishuTool: z.string().min(1).max(64).optional(),
  });
}

export type McpModelHistoryPin = Zod.infer<
  ReturnType<typeof mcpModelHistoryPinSchema>
>;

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
      mcpHistory: z
        .array(mcpModelHistoryPinSchema(z))
        .max(mcpModelHistoryLimit)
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
