import {
  DEntryDelegationToolInputSchema,
  DEntryTaskTerminalOutcomeSchema,
  BrandMediaToolReadSchema,
  BrandMediaHistoryReadSchema,
  isEmployeeMaterialHistoryProof,
  DEntryGoalMutationReceiptSchema,
  DEntryGoalMutationSchema,
  DEntryGoalScopeSchema,
} from '@allrice/contracts';
import { z } from 'zod';
import type { AccountMcpReverseCommand } from '../../mcp-services/runtime/gateway.js';
import { accountTeamToolHistorySchema } from '../account-capabilities/team-lease-wire.js';
import { accountTurnContextCommands } from '../account-capabilities/turn-context-wire.js';

export const nativeId = z.string().min(1).max(256);
export const inboxFacts = z.strictObject({
  messageId: nativeId,
  cursor: z.number().int().nonnegative(),
  observedCursor: z.number().int().nonnegative(),
  terminal: DEntryTaskTerminalOutcomeSchema.nullable(),
  terminalTurn: z.int().nonnegative().nullable().optional(),
});
const reverseWriteArgs = z.strictObject({
  id: nativeId,
  operationId: z.uuid(),
});
const scheduleInput = z.strictObject({
  messageId: nativeId,
  cursor: z.int().nonnegative(),
});
const scheduleWriteSource = z.discriminatedUnion('kind', [
  scheduleInput.extend({
    kind: z.literal('human'),
    requestId: nativeId,
    scopeId: z.uuid(),
  }),
  scheduleInput.extend({ kind: z.literal('schedule') }),
  scheduleInput.extend({
    kind: z.literal('goal'),
    goalId: nativeId,
    revision: z.int().positive(),
    round: z.int().positive(),
    turn: z.int().positive(),
    turnStart: z.int().nonnegative(),
  }),
]);
const scheduleWrite = z.strictObject({
  source: scheduleWriteSource,
  callCursor: z.int().positive(),
});
export type AccountScheduleWrite = z.infer<typeof scheduleWrite>;
export const accountDelegationBatchLimit = 64;

export const AccountGuestReadSessionRequestSchema = z.strictObject({
  command: z.literal('read-session'),
  generation: z.uuid(),
  args: z
    .strictObject({
      id: nativeId,
      peers: z.array(z.uuid()).optional(),
      returnFileProofIds: z.array(z.uuid()).min(1).max(512).optional(),
      vocational: z
        .union([z.literal(true), z.literal('projection')])
        .optional(),
    })
    .refine(({ peers, vocational }) => vocational !== 'projection' || !peers),
});
export const AccountGuestReadSessionsRequestSchema = z.strictObject({
  command: z.literal('read-sessions'),
  generation: z.uuid(),
  args: z.strictObject({
    ids: z.array(nativeId).min(1).max(accountDelegationBatchLimit),
  }),
});
const brandMediaOptionalToolFields = new Set([
  'articleId',
  'month',
  'timezone',
  'cursor',
]);
// Responses can encode an omitted tool option as null. Normalize only those
// exact options on the native wire before the existing strict read validation.
const nativeBrandMediaReadInput = z.preprocess((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, data]) => data !== null || !brandMediaOptionalToolFields.has(key),
    ),
  );
}, BrandMediaToolReadSchema);
const brandMediaReadInput = z.unknown().transform((input, context) => {
  const schema =
    input && typeof input === 'object' && 'history' in input
      ? BrandMediaHistoryReadSchema
      : nativeBrandMediaReadInput;
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) context.addIssue({ ...issue });
  return z.NEVER;
});
export const reverseRequest = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('delegate'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      callId: nativeId,
      messageId: nativeId,
      grantEpoch: z.uuid(),
      // Existing admitted Queue occurrences may still carry their original revision.
      preferenceRevision: z.int().nonnegative().optional(),
      request: DEntryDelegationToolInputSchema,
      history: accountTeamToolHistorySchema(z).optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('authorize-goal'),
    generation: z.uuid(),
    args: z.strictObject({
      scope: DEntryGoalScopeSchema,
      mutation: DEntryGoalMutationSchema,
    }),
  }),
  z.strictObject({
    command: z.literal('authorize-goal-round'),
    generation: z.uuid(),
    args: z.strictObject({ scope: DEntryGoalScopeSchema }),
  }),
  z.strictObject({
    command: z.literal('record-goal-mutation'),
    generation: z.uuid(),
    args: z.strictObject({
      scope: DEntryGoalScopeSchema,
      receipt: DEntryGoalMutationReceiptSchema,
    }),
  }),
  AccountGuestReadSessionRequestSchema,
  AccountGuestReadSessionsRequestSchema,
  ...accountTurnContextCommands(z),
  z.strictObject({
    command: z.literal('watch-tool-grants'),
    generation: z.uuid(),
    args: z.strictObject({ id: nativeId }),
  }),
  z.strictObject({
    command: z.literal('read-model'),
    generation: z.uuid(),
    args: z.strictObject({ id: nativeId }),
  }),
  z.strictObject({
    command: z.literal('read-ant-collab-grant'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      forExecution: z.literal(true).optional(),
      withTeamAvailability: z.literal(true).optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('read-brand-media-grant'),
    generation: z.uuid(),
    args: z.strictObject({ id: nativeId }),
  }),
  z.strictObject({
    command: z.literal('brand-media-ai'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      requestId: nativeId,
      messageId: nativeId,
      cursor: z.int().nonnegative(),
      // The authenticated capability reports tool-argument errors separately
      // from envelope and authority failures.
      output: z.unknown().optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('read-subagent-grant'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      returnProjection: z.literal(true).optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('brand-media'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      requestId: nativeId,
      messageId: nativeId,
      cursor: z.int().nonnegative(),
      read: z
        .strictObject({
          grant: z
            .string()
            .regex(/^sha256:[a-f0-9]{64}$/u)
            .optional(),
          input: brandMediaReadInput,
        })
        .refine(
          ({ grant, input }) =>
            grant !== undefined ||
            ('history' in input &&
              input.history.every(isEmployeeMaterialHistoryProof)),
        ),
    }),
  }),
  z.strictObject({
    command: z.literal('register-child'),
    generation: z.uuid(),
    args: z.strictObject({
      parent: nativeId,
      id: nativeId,
      subagentGrantEpoch: z.uuid().optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('begin-a2-write'),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
  z.strictObject({
    command: z.literal('begin-tool-a2-write'),
    generation: z.uuid(),
    args: reverseWriteArgs.extend({
      issuedAt: z.int().positive(),
      schedule: scheduleWrite.optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('discard-tool-a2-write'),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
  z.strictObject({
    command: z.literal('begin-terminal-a2-write'),
    generation: z.uuid(),
    args: reverseWriteArgs.extend({ issuedAt: z.int().positive() }),
  }),
  z.strictObject({
    command: z.enum([
      'finish-a2-write',
      'finish-ant-collab',
      'discard-terminal-a2-write',
    ]),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
  z.strictObject({
    command: z.enum([
      'begin-attachment',
      'publish-attachment',
      'finish-attachment',
    ]),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
]);
export type AccountHostReverseCommand =
  z.infer<typeof reverseRequest> | AccountMcpReverseCommand;
